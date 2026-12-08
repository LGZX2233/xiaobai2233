// Module IDE controller. Owns the reading position, cross-surface state &
// focus persistence, L0/L1/L2/L3 progressive disclosure toggles, and the
// dual-track continuity write protocol (light track default <-> in-place
// opportunistic formal execution upgrade).
import { escape, list, truncate, encode as enc, decode as dec, modulePathText, versionTag, sessionLabel, exactRef, sameRef,
  publishedWorkPlan, workPlanSelect } from './format.js';
import { createIdeData } from './data.js';
import { createPersonalState } from './personal.js';
import { FIRST_SHEET_PLATES, bindFirstSheetPlate, personalPlateOptions, renderFirstSheetPlate } from './first-sheet-plate.js';
import { readLocalImage } from '../mascot/local-image.js';
import { MASCOT_SKINS, readMascotPrefs, saveMascotPrefs } from '../mascot/preferences.js';
import { createBackgroundActivity } from './background-activity.js';
import { attachModuleSession, canAttachModuleSession, hasModuleSessionHost, openModuleSessionDialog } from './module-session.js';
import { deskScope, deskSessions, dockSession, desktopDock, scopedDockSessions, defaultNativeSession, ontologyViews, renderDesktop, renderHomeProjectDiscussion, bindDesktop, captureProjectMenu, restoreProjectMenu, nativeReplyIsComposing } from './desktop.js';
import { createEmbeddedConversation, createNativeConversation, fromEmbeddedConversation, nativeReplyQuote, nativeReplyText } from './native-conversation.js';
import { captureModuleReviewFocus, createProposalSources, modelBasisProposal, modelModuleProposal, moduleProposalScene, moduleProposalWrites, proposalModuleScope,
  isModuleProposalDeferred, projectDiscussionId, projectDiscussionPin,
  proposalSendAnchor, proposalSendDigest, proposalSendJournal } from './module-proposals.js';
import { governanceLabels, renderGovernance, bindGovernance } from './governance.js';
import { revealCanvasReference } from './map.js';
import { requirementClauses } from './versions.js';
import { buildWorkVm, businessVersion, readModuleConversationRows, resolveConversationScene } from './vm.js';
import {
  branchDecisionActions, canEnableBranchAdoption, canReadBranchDecisions,
  decisionChoices, openBranchDecisionDialog, scopedBranchDecision, verifyBranchDecision,
} from './branch-decisions.js';
import { createDynamicBackground } from './background.js';
import { enterView } from './motion.js';
import { homeActionWritable, maintenanceArchitecture, maintenanceTitle, renderHome, requirementRows } from './home.js';
import { activationDraft, discoveryIntakeText, discoveryNotice, discoveryRecovery, discoveryTurn, newDiscoveryIntent, observeDiscovery, openActivationReview } from './activation.js';
import { homeMapShowsProduct, productDeclarationExample, productDraftConflict, productProgressState } from './product-progress.js';
import { createProjectImportController } from './project-import.js';
import { businessMapTitles, edgesOf, renderModules, renderModuleWorkspace, bindAfterRender as bindMap } from './map.js';
import { renderConversations, workspaceEntryNames, bindAfterRender as bindConversations } from './conversations.js';
import { moduleRecordsRequest, recentModuleHostSessions, renderExecution, bindAfterRender as bindExecution } from './execution.js';
import { buildCrossPlatformContinuationPrompt, crossPlatformConversationKey, crossPlatformHostKey,
  handoffConflictCode, handoffConflictReason, parseCrossPlatformVersion, validCrossPlatformConversation } from '../cross-platform-conversations.js';
import { crossPlatformHandoffs, handoffEditor } from './cross-platform-handoff.js';
import {
  approvalHandoff, createPhaseApprovalDialogs, currentFormalTask, pendingDeliveryApproval,
  renderApprovalDialog, verifiedFormalSession,
} from './phase-approval.js';

import { renderWork, bindAfterRender as bindWork } from './work.js';
import { openWorkContinuation, readContinuedWork } from './work-continuation.js';
import {
  pageHead, actionButton, button, loadingState, unavailableState,
  icon,
} from './shell.js';

const IDE_VIEWS = new Set(['overview', 'modules', 'conversations', 'execution', ...Object.values(ontologyViews)]);
const FIND_PAGE_SIZE = 12;
const FIND_KINDS = { module: '模块', work: '工作', conversation: '对话', technical: '技术节点' };
const UPGRADE_STEPS = ['create-work', 'bind-work-conversation', 'prepare-formal-work'];
const PREPARE_STEP = 'prepare-formal-work';
const WORKBENCH_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ORIGINAL_OPERATION_REF = /^op_(?:[0-9a-f]{32}|[0-9a-f]{64})$/;
const INLINE_STUDIO_ACTIONS = new Set([
  'adopt-split', 'attach', 'attach-more', 'basis', 'confirm', 'conversation-new', 'edit-module', 'end', 'intake',
  'module-proposal',
]);
const HANDOFF_OPTIONS = [
  ['goal', '工作目标、便笺与样本'],
  ['basis', '工作实际固定的需求版本'],
  ['sources', '已登记的工作来源回合'],
  ['open', '仍未决的问题与例外'],
];
const SURFACES = [
  { id: 'overview', label: '项目', action: 'ide:surface:overview' },
  { id: 'modules', label: '模块', action: 'ide:surface:modules' },
  { id: 'conversations', label: '对话', action: 'ide:surface:conversations' },
  { id: 'execution', label: '执行', action: 'ide:surface:execution' },
  { id: 'project-versions', label: governanceLabels.versions, action: 'ide:surface:project-versions' },
];

function portableEdgeSources(declarations) {
  if (!declarations.length) return '';
  return `<section data-business-portable-sources><h3>工程清单来源</h3><ul>${declarations.map(item => {
    const { source, projectId, structureId, moduleId, module } = item;
    const identifiers = [
      ['工程', projectId], ['结构', structureId], ['使用方模块', moduleId], ['提供方模块', module],
    ].filter(([, value]) => value).map(([label, value]) => `${label} <code>${escape(value)}</code>`).join(' · ');
    const documents = [
      ['原件路径', source?.path], ['原件定位', source?.locator],
      ['文本 SHA-256', source?.textSha256], ['原件字节 SHA-256', source?.byteSha256],
    ].filter(([, value]) => value).map(([label, value]) => `<p>${label} <code>${escape(value)}</code></p>`).join('');
    return `<li>${identifiers ? `<p>${identifiers}</p>` : ''}
      ${source?.path ? documents : '<p>工程清单未提供可核对的原件路径。</p>'}</li>`;
  }).join('')}</ul></section>`;
}

export function createModuleIde(ctx = {}) {
  const data = createIdeData({
    mode: ctx.mode,
    currentConversationId: ctx.currentConversationId,
    hostSessions: ctx.hostSessions,
    snapshot: ctx.snapshot,
    readDirectory: ctx.readDirectory,
    readRecord: ctx.readRecord,
    workflowRead: ctx.workflowRead,
    results: ctx.results,
    loadOlderResults: ctx.loadOlderResults,
    learning: ctx.learning,
    attention: ctx.attention,
    host: ctx.host,
    identity: ctx.identity,
    toast: ctx.toast,
    render: () => ctx.render?.(),
    captureReadScope,
  });

  const state = {
    surface: 'overview',
    lensModuleId: null, sceneOrigin: null, sourceReturn: null, settingsOpen: false,
    dockSelections: new Map(), dockRefs: [],
    moduleIntent: null, profile: null, contextRead: null,
    focus: { level: 'project' },
    selectedSessionId: null,
    homeExpandedWorkId: null,
    execModuleFilter: null,
    execWorkId: null,
    versionWorkId: null,
    versionDiffOpen: false,
    arrangingTabs: false,
    legacyView: null,
    legacyRoute: null,
    menuOpen: false,
    handoffItems: new Set(['goal', 'basis', 'sources']),
    shouldRestoreFocus: false,
    restoredEditorFocus: false,
    pendingWrite: null,
    upgradeFeedback: null,
    motionOff: false,
    mounted: false,
    error: null,
    records: new Map(),
  };

  const projectImport = createProjectImportController({
    adapter: ctx.projectImport,
    scope: () => {
      const selected = ctx.projectImportScope ? ctx.projectImportScope() : data.scope();
      return selected ? JSON.stringify([selected.projectKey, selected.projectId, selected.storeId]) : null;
    },
    render: ctx.render, dialog: ctx.dialog, closeDialog: ctx.closeDialog,
    isLive: ctx.projectImportLive, isVisible: ctx.isHostVisible,
    canDiscuss: () => canDiscussProject(), refresh: ctx.refresh,
    canAnalyzeDiscussion: () => Boolean(canDiscussProject() && nativeMountAvailable && ctx.host?.openProjectDiscussion),
    async openAnalysisDiscussion(target) {
      const scope = data.scope();
      if (!scope || !canDiscussProject() || !nativeMountAvailable || !ctx.host?.openProjectDiscussion) return null;
      const expected = await projectDiscussionId(scope.projectId, scope.storeId);
      if ((target && target !== expected) || !writeScopeCurrent(scope)) return null;
      if (state.surface !== 'overview') goSurface('overview');
      await openProjectDiscussion(true);
      return writeScopeCurrent(scope) && state.focus.workspaceDiscussion && state.selectedSessionId === expected ? expected : null;
    },
    focusAnalysisDiscussion(target) {
      if (!state.focus.workspaceDiscussion || state.selectedSessionId !== target) return;
      const seat = shellEl()?.querySelector?.('[data-home-project-discussion] slot[data-native-embed]');
      const portal = seat?.assignedElements?.().find(el => el.hasAttribute('data-xiaobai-native-portal'));
      const content = portal?.querySelector('[data-conversation-session]');
      const editor = content?.dataset.conversationSession === target ? content.querySelector('[role="textbox"][contenteditable="true"]') : null;
      if (editor) editor.focus();
      else ctx.focus?.('[data-home-project-discussion] [data-desk-reading-target="transcript"]', 'nearest');
    },
    manifestPath: () => data.projection()?.portableProject?.manifestPath,
    shouldAutoOpen: () => {
      const projection = data.projection();
      return Boolean(projection && (projection.portableProject || !maintenanceArchitecture(data)));
    },
    initialOpen: ctx.initialProjectImport,
    workInfo(id) {
      const projection = data.projection();
      if (!projection || data.readState().stale) return null;
      const truncated = projection.coverage?.truncated;
      return { partial: !Array.isArray(projection.works) || truncated === true ||
        list(truncated).some(key => key === 'works' || key === 'project_work'),
      works: data.worksOfModule(id).filter(work => work.disposition === 'open') };
    },
    discuss: () => openProjectDiscussion(state.surface === 'overview'),
    async openModule(id, current, close) {
      if (!data.moduleOf(id)) await ctx.refresh?.();
      if (!current() || !data.moduleOf(id)) return false;
      close();
      focusModule(id);
      return true;
    },
  });

  const browserWindow = ctx.shell?.ownerDocument?.defaultView ?? globalThis.window;
  const proposalSends = proposalSendJournal(browserWindow);
  let personal = createPersonalState({ view: browserWindow });
  const projectStores = new Map();
  const continuationOwners = new Map();
  let personalScope = '';
  let personalHost = '';
  const backgroundActivity = createBackgroundActivity();
  const attentionControl = '[data-ide-attention-control]';
  const skillObservationTarget = '[data-ide-skill-target]';
  let attentionOpen = false;
  let attentionFocus;
  let projectMenuPosition;
  let attentionAnnouncer;
  let skillObservation = null;
  let skillObservationFocused = false;
  let sceneRevision = 0;
  let readSceneKey = null;
  const nativeMountAvailable = typeof ctx.nativeConversation?.mount === 'function';
  const nativePanelRequired = nativeMountAvailable && ctx.nativeConversation.presentation === 'embedded';
  const conversationVisible = () => state.surface === 'conversations' ||
    state.surface === 'overview' && state.focus.workspaceDiscussion === true;
  const isDiscussion = sessionId => typeof sessionId === 'string' && /^xiaobai-project-discussion-[a-f0-9]{32}$/.test(sessionId);
  const usesNativeProjectPanel = () => Boolean(state.focus?.projectIntake &&
    (state.focus.nativeProjectPanel || isDiscussion(state.selectedSessionId)));
  const nativeEmbedFor = sessionId => nativeMountAvailable && (nativePanelRequired ||
    (sessionId !== ctx.currentConversationId || typeof ctx.nativeConversation.read !== 'function') &&
    (!sessionId || ctx.nativeConversation.canMount?.(sessionId) !== false || typeof ctx.nativeConversation.read !== 'function'));
  const nativeEnabled = () => (nativeMountAvailable || typeof ctx.nativeConversation?.read === 'function') && ctx.nativeConversationLive?.() !== false;
  const canDiscussProject = () => Boolean(ctx.currentConversationId && nativeEnabled() && data.scope() &&
    typeof ctx.nativeConversation?.read === 'function' && typeof ctx.nativeConversation?.send === 'function' &&
    !data.readState().stale && !data.readState().forbidden && ctx.isWriteScopeCurrent?.() !== false);
  const verifyNative = async (sessionId, writable = false, discovery = false) => {
    if (!nativeEnabled() || !sessionId) return false;
    try {
      if (discovery && typeof ctx.nativeConversation.canDiscover === 'function') {
        return await ctx.nativeConversation.canDiscover(sessionId) === true;
      }
      if (typeof ctx.nativeConversation.verify === 'function') {
        const canWrite = await ctx.nativeConversation.verify(sessionId);
        return !writable || canWrite === true;
      }
      if (typeof ctx.nativeConversation.read !== 'function') return false;
      const result = await ctx.nativeConversation.read(sessionId);
      return result?.sessionId === sessionId && (!writable || result.canSend !== false && result.writable !== false);
    } catch { return false; }
  };
  const embeddedConversation = createEmbeddedConversation((...args) => ctx.nativeConversation.mount(...args), {
    render: () => ctx.render?.(),
    isCurrent: target => target.sessionKey === nativeTarget()?.sessionKey,
  });
  const nativeConversation = createNativeConversation(ctx.nativeConversation, {
    render: (follow, syncDraft) => {
      const nativeField = syncDraft && shellEl()?.querySelector?.('[data-native-reply]');
      if (nativeField && state.nativeTarget && !nativeReplyIsComposing(nativeField)) {
        const text = personal.draft('native-reply', state.nativeTarget.editor);
        if (nativeField.value !== text) nativeField.value = text;
      }
      const history = shellEl()?.querySelector?.('[data-native-history-status]');
      if (follow && history && history.scrollHeight - history.clientHeight - history.scrollTop < 32) {
        state.followNativeHistory = state.nativeTarget?.key;
      }
      ctx.render?.();
      watchProjectProposalSend();
      watchProposalSendRecovery();
      watchProjectDiscussion();
      watchActivationDiscovery();
      watchModuleProposal();
    },
    isCurrent: target => target.key === nativeTarget()?.key,
  });
  const proposalSources = createProposalSources(() => {
    ctx.render?.();
    watchModuleProposal();
  });
  const moduleProposalSeen = new Map();
  const discussionTurns = new Map();
  const modulePromptStart = '请从本项目对话整理一条业务模块建议。';
  const discoveryIntents = new Map();
  let discoveryJournal;
  let startingDiscovery = false;
  let checkedHomeDiscussion;
  let homeDiscussionFeedback;
  let resumeSelectedDiscussion = false;
  let projectProposalDispatch = null;
  let proposalSendRecovery = null;
  const discoveryKey = (scope, sessionId) => JSON.stringify([personalHost, ctx.currentConversationId, scope?.projectId, scope?.storeId, sessionId]);

  function activationIntent(target) {
    return target && discoveryIntents.get(discoveryKey(data.scope(), target.sessionId));
  }

  function proposalSendScope(scope) {
    if (!scope) return null;
    const host = ctx.nativeDraftHostScope?.();
    // DSH's draft namespace contains the currently open operator conversation. It can change
    // in the same tab, where the project and Store still own the outstanding proposal.
    const authority = Array.isArray(host) && host[0] === 'dsh' ? ['dsh'] : [personalHost];
    return [...authority, scope.projectId, scope.storeId];
  }
  const sameSendScope = scope => JSON.stringify(scope) === JSON.stringify(proposalSendScope(data.scope()));

  async function watchProposalSendRecovery() {
    const pending = proposalSendRecovery;
    if (!pending || pending.checked || pending.checking || !sameSendScope(pending.scope)) return;
    const target = nativeTarget();
    if (target?.sessionId !== pending.entry.sessionId) return;
    const view = nativeConversation.model(target);
    if (view?.status !== 'ready') return;
    const { entry, scope, purpose } = pending;
    let original;
    if (entry.contentDigest) {
      if (!entry.requestId) {
        // Earlier DSH clients reserved this record before receiving the SDK request ID.
        // The SDK abandons its submission if that reservation has been released.
        if (ctx.nativeConversation?.registersRequestBeforeSend && proposalSends.change(scope, purpose, entry.anchor, null)) {
          pending.checked = true;
          pending.notice = '上一条消息尚未交给宿主，可以重新发送。';
          ctx.render?.();
        }
        return;
      }
      const after = view.messages.findIndex(message => message.id === entry.afterUser && message.role === 'user');
      const candidates = view.messages.slice(after + 1).filter(message => message.role === 'user' &&
        message.requestId === entry.requestId);
      pending.checking = true;
      try { original = (await Promise.all(candidates.map(message => proposalSendDigest(message.text)))).includes(entry.contentDigest); }
      catch { return; }
      finally { pending.checking = false; }
      if (proposalSendRecovery !== pending || !sameSendScope(scope) || nativeTarget()?.key !== target.key) return;
    } else {
      original = view.messages.some(message => message.role === 'user' &&
        proposalSendAnchor(message.text.trimEnd()) === entry.anchor && (!entry.requestId || message.requestId === entry.requestId));
    }
    if (!original) return;
    const loaded = proposalSends.load(scope, purpose);
    const resolved = loaded.available && !loaded.entry || proposalSends.change(scope, purpose, entry.anchor, null);
    const seed = personal.get().projectNativeSeeds?.get(entry.sessionId);
    if (seed && proposalSendAnchor(seed.text) === entry.anchor) {
      seed.pending = false;
      seed.sent = true;
    }
    pending.checked = true;
    if (entry.contentDigest) {
      const draft = personal.draft('native-reply', target.editor);
      const quote = personal.draft('native-reply-quote', target.editor);
      const text = nativeReplyText(draft, quote);
      if (text && await proposalSendDigest(text).catch(() => '') === entry.contentDigest &&
          proposalSendRecovery === pending && sameSendScope(scope) && nativeTarget()?.key === target.key &&
          personal.draft('native-reply', target.editor) === draft && personal.draft('native-reply-quote', target.editor) === quote) {
        personal.setDraft('native-reply', '', target.editor);
        personal.setDraft('native-reply-quote', '', target.editor);
      }
    }
    pending.notice = resolved ? (entry.contentDigest ? '已在原对话核对到上一条消息。' : '已在原对话核对到本次提议。')
      : '已读到原消息，但标签页未能清理发件记录。可以在原对话继续。';
    ctx.render?.();
  }

  function watchProjectProposalSend() {
    const request = projectProposalDispatch;
    if (!request) return;
    const { seed, sessionId, focus, scope } = request;
    if (state.surface !== 'conversations' || state.focus !== focus || !writeScopeCurrent(scope)) {
      seed.notice = '还未发送。回到项目后可重新发起提议。';
      projectProposalDispatch = null;
      return;
    }
    const target = nativeTarget();
    if (target?.sessionId !== sessionId) return;
    const view = nativeConversation.model(target);
    if (!view || view.status === 'loading') return;
    projectProposalDispatch = null;
    if (view.canSend && !view.running && !view.blocked && !view.sending) void sendProjectSeed(sessionId);
    else {
      seed.retry = view.canSend && !view.blocked;
      seed.notice = view.blocked ? '先核对原发送结果。' : view.running ? '当前对话正在回复。可在回复结束后发送本次提议。'
        : '未发送提议。请核对项目对话连接。';
      ctx.render?.();
    }
  }

  function proposalTarget() {
    const target = state.nativeTarget;
    return conversationVisible() && state.selectedSessionId === target?.sessionId &&
      typeof ctx.run === 'function' && ctx.isWriteScopeCurrent?.() !== false &&
      typeof ctx.nativeConversation?.read === 'function' && (activationIntent(target) ||
        moduleProposalScene(data.projection(), target) && moduleProposalWrites.some(capability)) ? target : null;
  }

  function readProposalSources() {
    const target = proposalTarget();
    if (!moduleProposalScene(data.projection(), target) || !moduleProposalWrites.some(capability)) return proposalSources.read(null);
    const items = proposalSources.read(target, nativeConversation.model(target));
    if (!isDiscussion(target.sessionId)) return items;
    const pin = currentDiscussionPin();
    return items.filter(item => item.suggested?.basisPin === pin);
  }

  function currentDiscussionPin() {
    const projection = data.projection();
    return projectDiscussionPin(projection?.requirement?.ref, projection?.intake?.ref, projection?.requirementDraft?.ref);
  }

  function discussionReply(target, view) {
    if (!isDiscussion(target?.sessionId) || view?.status !== 'ready' || view.running || view.sending || !view.canSend) return null;
    const user = view.messages.findLastIndex(message => message.role === 'user');
    if (user < 0) return null;
    const replies = view.messages.slice(user + 1).filter(message => message.role === 'assistant' && message.complete !== false);
    const proposals = replies.flatMap(message => {
      const items = [modelBasisProposal(message), modelModuleProposal(message)];
      return items.flatMap((proposal, index) => proposal ? [{ message, proposal, type: index === 0 ? 'basis' : 'module' }] : []);
    });
    return proposals.length === 1 ? { ...proposals[0], user: view.messages[user] } : null;
  }

  function watchProjectDiscussion() {
    const target = projectDiscussionTarget();
    const reply = discussionReply(target, nativeConversation.model(target));
    if (reply?.type !== 'basis' || reply.proposal.basisPin !== currentDiscussionPin() ||
        discussionTurns.get(target.sessionId) === reply.message.id) return;
    const intent = newDiscoveryIntent(ui(), target.sessionId, { afterUser: '', purpose: 'discussion' });
    if (!intent) return;
    intent.onlyUser = reply.user.id;
    intent.reviewedDraft = intent.expectedDraftRef?.digest;
    discussionTurns.set(target.sessionId, reply.message.id);
    if (discussionTurns.size > 16) discussionTurns.delete(discussionTurns.keys().next().value);
    rememberDiscovery(intent);
  }

  function projectDiscussionTarget() {
    const target = state.nativeTarget;
    const scope = data.scope();
    return conversationVisible() && state.focus.projectIntake && isDiscussion(target?.sessionId) &&
      scope && writeScopeCurrent(scope) ? target : null;
  }

  function canOpenProposal() {
    const shell = shellEl();
    const selector = 'dialog[open], [role="dialog"][aria-modal="true"]';
    const visible = root => Array.from(root?.querySelectorAll?.(selector) ?? []).some(dialog => dialog.getClientRects().length);
    return !visible(shell?.getRootNode?.()) && !visible(shell?.ownerDocument);
  }

  function moduleProposalTurn(target, view) {
    if (!target || view?.status !== 'ready') return null;
    const user = view.messages.findLastIndex(message => message.role === 'user');
    if (user < 0) return null;
    const seed = personal.get().projectNativeSeeds?.get(target.sessionId);
    const anchored = seed?.text.startsWith(modulePromptStart) &&
      view.messages.slice(0, user + 1).some(message => message.role === 'user' && message.text === seed.text);
    const replies = view.messages.slice(user + 1).filter(message => message.role === 'assistant' && message.complete !== false);
    return { seed: anchored ? seed : null, replies };
  }

  function moduleProposalNotice(target, view) {
    const turn = moduleProposalTurn(target, view);
    if (!turn?.seed || !turn.replies.length || view.running || view.sending) return '';
    if (!sameRef(turn.seed.requirementRef, data.projection()?.requirement?.ref)) {
      return '现行需求已更新，请从当前依据重新提出模块建议。';
    }
    const candidates = turn.replies.filter(modelModuleProposal);
    if (candidates.length > 1) return '本轮有多份模块建议，请在原会话确认一份完整提议。';
    return candidates.length ? '' : '继续在此对话确认相关需求、模块名称和职责，即可审阅模块提议。';
  }

  function watchModuleProposal() {
    const target = proposalTarget();
    const projection = data.projection();
    const view = nativeConversation.model(target);
    if (!ctx.inlineStudioAction || !moduleProposalScene(projection, target) || !projection?.requirement?.ref ||
        view?.status !== 'ready') return;
    const discussion = isDiscussion(target.sessionId);
    const pinned = discussion ? discussionReply(target, view) : null;
    if (discussion && (pinned?.type !== 'module' || pinned.proposal.basisPin !== currentDiscussionPin())) return;
    const turn = moduleProposalTurn(target, view);
    const existing = moduleProposalSeen.get(target.key);
    const seen = existing ?? new Set(turn?.seed || discussion ? [] : view.messages.filter(message => message.role === 'assistant').map(message => message.id));
    if (!existing) {
      moduleProposalSeen.set(target.key, seen);
      if (moduleProposalSeen.size > 16) moduleProposalSeen.delete(moduleProposalSeen.keys().next().value);
    }
    if (!turn || view.running || view.sending || !view.canSend || !canOpenProposal() ||
        turn.seed && !sameRef(turn.seed.requirementRef, projection.requirement.ref)) return;
    const candidates = turn.replies.filter(modelModuleProposal);
    if (candidates.length !== 1) return;
    const item = readProposalSources().find(candidate => candidate.message.id === candidates[0].id &&
      candidate.suggested && !seen.has(candidate.message.id) && !projection.moduleProposalDecisions.includes(candidate.id));
    if (!item || isModuleProposalDeferred(projection, item.id)) return;
    seen.add(item.message.id);
    queueMicrotask(() => {
        if (target.key === proposalTarget()?.key && (!discussion || pinned.proposal.basisPin === currentDiscussionPin()) &&
          sameRef(data.projection()?.requirement?.ref, projection.requirement.ref) &&
          canOpenProposal()) {
        void studioAction('module-proposal:' + enc(item.message.id));
      }
    });
  }

  function watchActivationDiscovery() {
    const target = proposalTarget();
    const intent = activationIntent(target);
    if (!intent || intent.reading || state.pendingWrite) return;
    const latest = () => nativeConversation.model(target);
    const view = latest();
    const turn = discoveryTurn(intent, view);
    if (!turn || !view.canSend || turn.signature === intent.observation && !intent.pendingSource) return;
    const current = () => target.key === proposalTarget()?.key && intent === activationIntent(target) &&
      ctx.nativeConversationLive?.() !== false && writeScopeCurrent(intent) && latest()?.canSend === true;
    void observeDiscovery(intent, view, {
      data, current, latest,
      available: () => homeActionWritable(ui(), 'import-basis-proposal') && !continuityBlock('import-basis-proposal'),
      refresh: () => ctx.refresh?.(),
      submit: input => commitContinuity('import-basis-proposal', input, { successToast: '' }),
      notify: message => { intent.notice = message; ctx.render?.(); },
    }).then(() => {
      const draft = activationDraft(data.projection());
      if (intent.purpose && current() && draft?.sessionId === target.sessionId && draft.ref.digest === intent.expectedDraftRef?.digest &&
          draft.ref.digest !== intent.reviewedDraft && canOpenProposal()) {
        intent.reviewedDraft = draft.ref.digest;
        reviewActivation();
      }
      const nextTurn = current() && discoveryTurn(intent, latest());
      if (nextTurn && nextTurn.signature !== turn.signature) watchActivationDiscovery();
    });
  }

  function rememberDiscovery(intent) {
    const key = discoveryKey(intent, intent.sessionId);
    discoveryIntents.delete(key);
    discoveryIntents.set(key, intent);
    if (discoveryIntents.size > 16) discoveryIntents.delete(discoveryIntents.keys().next().value);
  }

  async function startProjectDiscovery(selectedEntries = []) {
    if (startingDiscovery) return;
    const scope = data.scope();
    const focus = state.focus;
    const current = () => scope && state.focus === focus && writeScopeCurrent(scope);
    if (!current() || !canDiscussProject()) {
      ctx.toast?.('请重新读取项目连接后继续梳理。');
      return;
    }
    startingDiscovery = true;
    try {
      if (!data.projection()?.intake) {
        if (!homeActionWritable(ui(), 'save-basis-intake')) {
          ctx.toast?.('当前连接暂不能保存梳理材料。');
          return;
        }
        try {
          await commitContinuity('save-basis-intake', { text: discoveryIntakeText(ui(), selectedEntries), expectedRef: null },
            { successToast: '' });
        } catch (error) {
          if (!['STALE_REVISION', 'CAS_CONFLICT'].includes(error?.code)) throw error;
          await ctx.refresh?.();
        }
      }
      if (!current()) return;
      if (!data.projection()?.intake?.ref) {
        ctx.toast?.('梳理材料保存后暂未读回，请刷新后继续。');
        return;
      }
      const seed = ({ sessionId: selectedSession }) => {
        if (!current() || data.readState().stale || data.readState().forbidden) return '';
        const previous = discoveryIntents.get(discoveryKey(scope, selectedSession));
        if (previous?.prompt && ensurePersonal().get().projectNativeSeeds?.get(selectedSession)?.pending) return previous.prompt;
        const intent = newDiscoveryIntent(ui(), selectedSession, { selectedEntries });
        if (!intent) { ctx.toast?.('项目梳理材料的版本暂不可核对，请刷新后继续。'); return ''; }
        rememberDiscovery(intent);
        return intent.prompt;
      };
      if (!await discussProject(seed, { allowEmptyIntake: true }) && current()) {
        ctx.toast?.('请重新读取项目连接后继续梳理。');
      }
    } catch (error) {
      if (current()) ctx.toast?.(error?.message || '项目梳理暂未启动，请核对当前连接后继续。');
    } finally {
      startingDiscovery = false;
    }
  }

  async function startProjectProposal(purpose) {
    const labels = { activate: '项目激活提议', add: '模块提议', revise: '需求修订提议', split: '模块拆分提议' };
    if (!Object.hasOwn(labels, purpose)) return;
    const label = labels[purpose];
    watchProjectProposalSend();
    if (startingDiscovery || projectProposalDispatch) return;
    const scope = data.scope();
    const focus = state.focus;
    const projection = data.projection();
    const current = () => scope && focus === state.focus && writeScopeCurrent(scope);
    if (!current() || !canDiscussProject()) return;
    const sendScope = proposalSendScope(scope);
    const journal = proposalSends.load(sendScope, purpose);
    if (!journal.available || journal.entry) {
      startingDiscovery = true;
      try {
        if (journal.entry) {
          proposalSendRecovery = { scope: sendScope, purpose, entry: journal.entry,
            notice: '正在核对原提议的发送结果。' };
          if (await discussProject('', { allowEmptyIntake: true, sessionId: journal.entry.sessionId })) {
            watchProposalSendRecovery();
          } else if (current()) ctx.toast?.('原提议的发送结果待核对，请在宿主中打开原对话。');
        } else {
          await discussProject('', { allowEmptyIntake: true });
          ctx.toast?.('无法保存可恢复的发件记录。已保留项目对话，可在对话中继续。');
        }
      } finally { startingDiscovery = false; }
      return;
    }
    proposalSendRecovery = null;
    const requirement = projection?.requirement;
    if ((purpose === 'activate' && (requirement || !projection?.intake?.ref)) ||
        (purpose !== 'activate' && !requirement?.ref)) return;
    const proposalAction = purpose === 'add' ? 'save-business-module' : 'publish-basis';
    if (!homeActionWritable(ui(), proposalAction) || continuityBlock(proposalAction)) return;
    const seeds = ensurePersonal().get().projectNativeSeeds;
    if (Array.from(seeds?.values() ?? []).some(seed => seed.auto && seed.label === label && seed.pending)) {
      ctx.toast?.('已有同类提议发送待核对，请先查看原对话。');
      return;
    }
    const active = nativeTarget();
    if (seeds?.get(active?.sessionId)?.label === label && nativeConversation.model(active)?.running) return;
    startingDiscovery = true;
    try {
      const opened = await discussProject(({ sessionId }) => {
        if (!current()) return '';
        if (purpose === 'add') {
          if (!sameRef(data.projection()?.requirement?.ref, requirement.ref)) return '';
          const context = proposalModuleScope(data.projection());
          return [modulePromptStart, '先核对现行需求与已有职责。如果没有足够依据，请先问我。',
            '只有完整提议才在最终回复输出一个 xiaobai-module-proposal JSON 围栏。字段为 name、responsibility、requirement，可附 overlapModuleIds。不要创建模块。',
            '现行需求：' + requirement.title + ' · ' + requirement.ref.revision_id,
            requirement.goal,
            `模块目录已读取 ${context.loaded} 个，本次列出 ${context.sampled.length} 个。` +
              (context.partial ? '目录只读取了一部分。' : '') +
              (context.partial || context.omitted ? '请注明职责核对范围，不能认定未列出的模块没有重叠。' : ''),
            '当前模块：' + JSON.stringify(context.sampled
              .map(module => ({ id:module.id, name:module.name, responsibility:truncate(module.responsibility, 200) }))),
            '本次提议标识：' + globalThis.crypto.randomUUID()].filter(Boolean).join('\n');
        }
        const intent = newDiscoveryIntent(ui(), sessionId, { purpose });
        if (!intent) return '';
        intent.reviewedDraft = intent.expectedDraftRef?.digest;
        rememberDiscovery(intent);
        return intent.prompt;
      }, { allowEmptyIntake: true, requirementRef: purpose === 'add' ? requirement.ref : null,
        seedLabel: label, proposalAction, proposalPurpose: purpose });
      if (!opened && current()) ctx.toast?.('当前会话暂不可写，请核对连接后重试。');
    } catch (error) {
      if (current()) ctx.toast?.(error?.creationUnconfirmed ? '独立对话建立结果待核对。请在宿主会话列表查看原对话。'
        : error?.message || '暂时无法打开项目提议对话。');
    } finally {
      startingDiscovery = false;
    }
  }

  async function reviseActivation(sessionId, current) {
    if (isDiscussion(sessionId)) {
      if (!usesNativeProjectPanel() || state.selectedSessionId !== sessionId) await openProjectDiscussion();
      if (state.selectedSessionId === sessionId) ctx.toast?.('可以在原对话里说明想调整的地方。');
      return;
    }
    async function prepare() {
      try {
        const history = await ctx.nativeConversation.read(sessionId);
        if (!current() || history?.sessionId !== sessionId || !Array.isArray(history.messages)) return '';
        const afterUser = history.messages.findLast(message => message.role === 'user')?.id ?? null;
        const intent = newDiscoveryIntent(ui(), sessionId, { afterUser });
        if (intent) {
          intent.notice = '请在原会话说明要调整的内容。新方案会出现在审阅入口。';
          rememberDiscovery(intent);
        } else ctx.toast?.('项目方案的当前版本暂不可核对，请刷新后继续。');
      } catch (error) {
        if (current()) ctx.toast?.(error?.message || '暂时无法读取原会话，请重新核对连接。');
      }
      return '';
    }
    if (!await discussProject(prepare, { allowEmptyIntake: true, sessionId }) && current()) {
      ctx.toast?.('原梳理会话暂不可写，请核对会话归属或连接。');
    }
  }

  function recentDiscoverySession() {
    const scope = data.scope();
    return activationDraft(data.projection())?.sessionId || [...discoveryIntents.values()].findLast(intent =>
      discoveryIntents.get(discoveryKey(scope, intent.sessionId)) === intent)?.sessionId;
  }

  function reviewActivation() {
    const reviewUi = ui();
    const scope = data.scope();
    const focus = state.focus;
    const inSourceDiscussion = usesNativeProjectPanel() && state.selectedSessionId === activationDraft(data.projection())?.sessionId;
    const current = () => {
      const latest = data.scope();
      return scope && latest?.projectId === scope.projectId && latest.storeId === scope.storeId &&
        state.focus === focus && !data.readState().forbidden && ctx.isReadScopeCurrent?.() !== false &&
        ctx.isHostVisible?.() !== false;
    };
    if (!current()) return;
    return openActivationReview(reviewUi, {
      current,
      revise: sessionId => reviseActivation(sessionId, () => current() && writeScopeCurrent(scope)),
      onActivated: () => {
        ensurePersonal().update(value => { value.homeMapView = 'modules'; });
        if (inSourceDiscussion) {
          ctx.render?.();
          ctx.toast?.('项目需求已发布。');
          return;
        }
        goSurface('overview');
        ctx.toast?.('项目需求已发布。');
      },
      checkReceipt: async () => {
        if (!current() || !writeScopeCurrent(scope)) return;
        const receipts = await reconcileWrites(scope);
        if (current()) await ctx.refresh?.();
        return receipts?.get('publish-basis');
      },
    });
  }

  function observeReadScene() {
    const scope = data.scope();
    const key = JSON.stringify([scope?.projectId, scope?.storeId, scope?.asOf, state.surface, state.legacyView,
      state.focus?.level, state.focus?.id, state.focus?.moduleId, state.focus?.workId, state.lensModuleId,
      state.execModuleFilter, state.execWorkId, state.selectedSessionId, state.dockSessionId]);
    if (key !== readSceneKey) {
      readSceneKey = key;
      sceneRevision += 1;
    }
    return sceneRevision;
  }

  function captureReadScope() {
    const revision = observeReadScene();
    return () => revision === observeReadScene();
  }
  function scopeParts() {
    return deskScope({state, data});
  }
  function editorScope(key) {
    const scene = scopeParts();
    const workId = key?.startsWith?.('work:') ? key.slice(5) : (data.workOf(key)?.id ?? scene.work?.id ?? null);
    const moduleId = workId ? data.workOf(workId)?.moduleId : scene.moduleId;
    if (state.focus.level === 'conversation' && state.focus.workId === workId && state.selectedSessionId) {
      return [state.focus.moduleId ?? null, workId, state.selectedSessionId];
    }
    const slot = JSON.stringify([moduleId ?? null, workId]);
    return [moduleId ?? null, workId, state.dockSelections.get(slot) ?? null];
  }
  let background = null;
  let backgroundCanvas = null;
  let backgroundView = null;
  let restoredSurface = false;
  let boundShellEl = null;
  let suppressScrollCaptureUntil = 0;
  let isRendering = false;
  let lastRenderedObjectKey = null;
  let pendingPortalControl = null;
  let fileReturn = null;
  const moduleRecordCache = new Map();
  const crossPlatformOrigins = new Map();
  let openingCrossPlatform = false;
  let evidenceScene = null;
  let moduleReader = null;
  let invalidateFindDialog = null;

  let currentPlate = null;
  let unbindPlate = null;
  const imageTickets = { plate: 0, mascot: 0 };
  const flushPersonal = () => {
    if (!personalScope || personalScope === 'unbound') return;
    captureCurrentObjectState();
    personal.saveNow();
  };
  browserWindow?.addEventListener('pagehide', flushPersonal);
  browserWindow?.addEventListener('xiaobai:mascot-pref-changed', syncMascotControls);

  const root = () => ctx.root ?? null;
  const shellEl = () => ctx.shell ?? null;
  const identity = () => { try { return ctx.identity?.() ?? ctx.host?.name ?? '当前项目'; } catch { return '当前项目'; } };
  const capability = name => data.capabilityState(name).available;
  const capabilityReason = name => data.capabilityState(name).reason;
  const phaseApprovals = createPhaseApprovalDialogs({
    show: showPhaseApproval,
    close: panel => ctx.closeDialog?.(panel),
    blocked: () => Boolean(shellEl()?.querySelector('.dialog-backdrop,[role="dialog"][aria-modal="true"]')),
  });

  function phaseApprovalScene() {
    if (state.legacyView || ctx.phaseApprovalLive?.() === false) return null;
    if (state.surface === 'modules' && state.focus.level === 'work') {
      const work = data.workOf(state.focus.id);
      const displayed = shellEl()?.querySelector('.desk-work-details[data-work-id]');
      return work && displayed?.dataset.workId === work.id ? { work } : null;
    }
    if (state.surface !== 'conversations' || !state.selectedSessionId ||
        !shellEl()?.querySelector('.desk-conversation-canvas[data-conversation-session]')) return null;
    const scene = resolveConversationScene(ui(), state.selectedSessionId, state.focus);
    return scene?.work ? scene : null;
  }

  function phaseSceneKey(scene) {
    return scene ? JSON.stringify([scene.work.id, scene.session?.sessionId ?? null, scene.attemptId ?? null]) : null;
  }

  function readAttention(includeSecondary = false) {
    const live = includeSecondary ? (ctx.mascotActivityLive ?? ctx.backgroundActivityLive) : ctx.backgroundActivityLive;
    if (live?.() !== true || (state.legacyView && !includeSecondary)) {
      attentionOpen = false;
      return null;
    }
    const { moduleId, work } = scopeParts();
    const model = backgroundActivity.sync(data, {
      surface: state.surface, workId: work?.id, moduleId, sessionId: state.dockSessionId, hostScope: personalHost,
    });
    if (!model.available) attentionOpen = false;
    return { ...model, open: attentionOpen };
  }

  function announceAttention() {
    const cue = shellEl()?.querySelector?.('[data-ide-attention-cue]');
    if (!attentionAnnouncer && !shellEl()?.querySelector?.('[data-ide-attention-toggle]')) return;
    if (!attentionAnnouncer) {
      const region = shellEl().ownerDocument.createElement('div');
      region.className = 'desk-attention-announcer';
      region.setAttribute('role', 'status');
      region.setAttribute('aria-atomic', 'true');
      root()?.append(region);
      attentionAnnouncer = region;
    }
    const key = cue?.dataset.alertKey;
    if (attentionAnnouncer.dataset.alertKey === key) return;
    if (key) {
      attentionAnnouncer.dataset.alertKey = key;
      if (!cue.hidden) cue.dataset.attentionArrival = '';
    } else delete attentionAnnouncer.dataset.alertKey;
    attentionAnnouncer.textContent = [...(cue?.querySelectorAll('.desk-attention-kind, .desk-attention-subject strong, .desk-attention-text p') ?? [])]
      .map(part => part.textContent).join('，');
  }

  function showPhaseApproval(gate) {
    const sceneKey = phaseSceneKey(phaseApprovalScene());
    const canOpenOrigin = Boolean(gate.origin && ctx.host?.openSession);
    const testBridge = canOpenOrigin && gate.origin.id === ctx.currentConversationId &&
      gate.review?.evidenceMode === 'test' && ctx.testApprovalAvailable?.() === true;
    return ctx.dialog?.('执行流阶段审批 · 交付', renderApprovalDialog(gate, { canOpenOrigin, testBridge }), panel => {
      const scene = phaseApprovalScene();
      const current = pendingDeliveryApproval(data, scene?.work);
      if (sceneKey !== phaseSceneKey(scene) || current?.key !== gate.key) {
        ctx.closeDialog?.(panel);
        ctx.toast?.('当前待审快照已变更，请重新核对。');
        return;
      }
      return copyText(approvalHandoff(current), '审阅交接');
    });
  }

  function ensurePersonal() {
    const scope = data.scope();
    const key = scope ? JSON.stringify([scope.projectId, scope.storeId]) : 'unbound';
    const host = (nativeMountAvailable || typeof ctx.nativeConversation?.read === 'function') ? ctx.nativeDraftHostScope?.() : null;
    const hostKey = Array.isArray(host) && host.length === 2 && host.every(part => typeof part === 'string' && part)
      ? JSON.stringify(host) : '';
    if (key !== personalScope || hostKey !== personalHost) {
      checkedHomeDiscussion = null;
      homeDiscussionFeedback = null;
      nativeConversation.stop();
      embeddedConversation.stop();
      resetAttention();
      data.reset();
      const storeKey = JSON.stringify([key, hostKey]);
      personal = projectStores.get(storeKey) ?? createPersonalState({ editorScope, view: browserWindow,
        replyDraftScope: scope && hostKey ? [...host, scope.projectId, scope.storeId] : null });
      if (projectStores.has(storeKey)) personal.refreshFirstSheet();
      if (scope) projectStores.set(storeKey, personal);
      state.sceneOrigin = state.sourceReturn = pendingPortalControl = fileReturn = null;
      state.lensModuleId = state.profile = state.contextRead = state.moduleIntent = null;
      state.dialoguePage = null;
      state.maintenanceFocus = state.maintenanceDocument = null;
      state.upgradeFeedback = null;
      state.homeProductDraft = state.homeProductNotice = state.homeProductFocus = null;
      state.homeProductAuto = false;
      state.settingsOpen = false;
      state.execModuleFilter = state.execWorkId = state.versionWorkId = null;
      state.dockSelections = personal.get().dockSelections ?? new Map();
      personal.get().dockSelections = state.dockSelections;
      personalScope = key;
      personalHost = hostKey;
      discoveryJournal = discoveryRecovery(browserWindow, hostKey, ctx.currentConversationId, scope);
      for (const intent of discoveryJournal?.load() ?? []) {
        if (!discoveryIntents.has(discoveryKey(scope, intent.sessionId))) rememberDiscovery(intent);
      }
      restoredSurface = false;
      const saved = personal.load();
      state.surface = saved.surface && IDE_VIEWS.has(saved.surface) ? saved.surface : 'overview';
      state.focus = saved.focus && typeof saved.focus === 'object' ? saved.focus : { level: 'project' };
      resumeSelectedDiscussion = state.surface === 'overview' && state.focus.workspaceDiscussion === true;
      if (resumeSelectedDiscussion) state.focus = { level: 'project' };
      state.motionOff = saved.motion === false;
      state.selectedSessionId = resumeSelectedDiscussion ? null : saved.conversationSelection || null;
      state.shouldRestoreFocus = false;
      state.restoredEditorFocus = false;
    }
    return personal;
  }

  function resetAttention() {
    backgroundActivity.reset();
    attentionOpen = false;
    attentionFocus = null;
    attentionAnnouncer?.remove();
    attentionAnnouncer = null;
    selectSkillObservation(null);
  }

  function selectSkillObservation(ref) {
    skillObservation = ref ? { ref, listOpen: true, recordOpen: true, focusPending: true } : null;
    skillObservationFocused = false;
  }

  function captureSkillObservation() {
    if (!skillObservation || skillObservation.focusPending) return;
    const summary = shellEl()?.querySelector?.(skillObservationTarget);
    if (!summary) return;
    skillObservation.listOpen = summary.closest('[data-ide-skill-observations]')?.open ?? false;
    skillObservation.recordOpen = summary.parentElement.open;
  }

  function focusSkillObservation(host) {
    if (!skillObservation || (!skillObservation.focusPending && !skillObservationFocused)) return;
    const reveal = skillObservation.focusPending;
    skillObservation.focusPending = false;
    skillObservationFocused = false;
    const target = host.querySelector(skillObservationTarget);
    if (!target) return;
    if (reveal) target.scrollIntoView?.({ block: 'nearest' });
    target.focus({ preventScroll: true });
  }

  function currentObjectKey() {
    if (state.surface === 'modules' && state.focus?.level === 'work' && state.focus.id) {
      return 'work:' + state.focus.id;
    }
    if (state.surface === 'modules' && state.focus?.level === 'module' && state.focus.id) {
      return 'module:' + state.focus.id;
    }
    if (state.surface === 'conversations' && state.selectedSessionId) {
      return 'conversation:' + state.selectedSessionId;
    }
    if (Object.values(ontologyViews).includes(state.surface)) return state.surface + ':' + (state.lensModuleId || '');
    if (state.surface === 'execution') return 'surface:execution';
    return 'surface:overview';
  }

  function editorSceneKey(objectKey = currentObjectKey()) {
    return JSON.stringify([personalScope, objectKey, ...editorScope(objectKey)]);
  }

  function displayedOwnsEditor(displayed, objectKey) {
    if (displayed?.dataset?.editorScene) return displayed.dataset.editorScene === editorSceneKey(objectKey);
    return !displayed?.dataset?.objectKey || displayed.dataset.objectKey === objectKey;
  }

  function activeElementInShell() {
    const host = shellEl();
    const docRoot = root();
    const active = docRoot?.activeElement ?? host?.ownerDocument?.activeElement ?? null;
    if (active && (!host || host.contains(active))) return active;
    return null;
  }

  function captureCurrentObjectState(event = null) {
    if (!personalScope || personalScope === 'unbound' || isRendering) return;
    if (event && ['scroll', 'focusout', 'mouseup'].includes(event.type) && Date.now() < suppressScrollCaptureUntil) return;
    const person = personal;
    const host = shellEl();
    const main = host?.querySelector?.('.studio-main');
    const displayed = host?.querySelector?.('.ide-app');
    if (displayed?.hasAttribute?.('data-ide-error')) return;
    const objKey = currentObjectKey();
    if (!displayedOwnsEditor(displayed, objKey)) return;
    const scrollRegions = Object.fromEntries(Array.from(host?.querySelectorAll?.('[data-ide-scroll]') ?? []).map(el => [el.dataset.ideScroll, el.scrollTop]));
    const patch = { scrollRegions };
    if (main && typeof main.scrollTop === 'number') {
      patch.scrollTop = main.scrollTop;
    }
    const candidate = (event?.target && event.target.matches?.('textarea,input'))
      ? event.target
      : activeElementInShell();
    if (candidate && candidate.dataset && (candidate.dataset.ideNote || candidate.dataset.ideDraft || candidate.dataset.ideSessionLabel ||
        candidate.dataset.ideRetainSelection !== undefined)) {
      const targetObjKey = candidate.dataset.ideObject || objKey;
      const fieldPatch = { ...patch };
      if (candidate.dataset.ideFocusKey) fieldPatch.focusKey = candidate.dataset.ideFocusKey;
      if (typeof candidate.selectionStart === 'number') {
        fieldPatch.selection = [
          candidate.selectionStart,
          candidate.selectionEnd,
          candidate.selectionDirection || 'none',
        ];
      }
      if (typeof candidate.scrollTop === 'number') fieldPatch.fieldScroll = candidate.scrollTop;
      if (candidate.dataset.ideNote) person.setNote(candidate.dataset.ideNote, candidate.value);
      if (candidate.dataset.ideDraft) person.setDraft(candidate.dataset.ideDraft, candidate.value);
      if (candidate.dataset.ideSessionLabel) person.setLabel(candidate.dataset.ideSessionLabel, candidate.value);
      person.patchObjectState(targetObjKey, fieldPatch);
      return;
    }
    if (Object.keys(patch).length) {
      person.patchObjectState(objKey, patch);
    }
  }

  function bindPlate(plate) {
    unbindPlate?.();
    currentPlate = plate;
    unbindPlate = plate ? bindFirstSheetPlate(plate, { isMotionEnabled: () => !state.motionOff }) : null;
  }
  function updatePlate() {
    const host = shellEl();
    const prefs = personal.get();
    const controls = host?.querySelector?.('[data-desk-plate-controls]');
    if (controls) {
      controls.hidden = prefs.firstSheetPlate !== 'mascot';
      controls.querySelector('[data-plate-clear]').hidden = !prefs.firstSheetCustomImage;
    }
    const plate = host?.querySelector?.('.desk-first-plate');
    if (!plate) return;
    const options = personalPlateOptions(prefs, browserWindow);
    plate.dataset.plateKind = options.plate;
    plate.innerHTML = renderFirstSheetPlate(options);
    bindPlate(plate);
  }
  function syncMascotControls() {
    imageTickets.mascot++;
    const host = shellEl();
    const { skin } = readMascotPrefs(browserWindow);
    for (const card of host?.querySelectorAll?.('[data-mascot-skin-choice]') ?? []) {
      card.setAttribute('aria-pressed', String(card.dataset.mascotSkinChoice === skin));
    }
    const controls = host?.querySelector?.('[data-desk-mascot-controls]');
    if (controls) controls.hidden = skin !== 'custom';
    if (currentPlate?.dataset.plateKind === 'mascot') updatePlate();
  }
  function renderSettingsChoice(target) {
    const host = shellEl();
    ctx.render?.();
    if (target?.dataset?.action) {
      host?.querySelector?.(`[data-action="${CSS.escape(target.dataset.action)}"]`)?.focus({ preventScroll: true });
    }
  }
  function ensureShellPersistenceListeners() {
    const host = shellEl();
    if (!host || boundShellEl === host) return;
    boundShellEl = host;
    const userMoved = () => {
      fileReturn = null;
      if (state.sourceTurn) state.sourceTurn.focusPending = false;
    };
    host.addEventListener('pointerdown', userMoved, true);
    host.addEventListener('keydown', userMoved, true);
    host.addEventListener('toggle', event => {
      const details = event.target;
      if (details?.isConnected && details.hasAttribute?.('data-home-product-help')) {
        ensurePersonal().update(value => { value.homeProductHelpOpen = details.open; });
      }
      if (details?.isConnected && details.hasAttribute?.('data-home-requirement-details')) {
        ensurePersonal().update(value => { value.homeRequirementDetailsOpen = details.open; });
      }
      if (details?.isConnected && details.hasAttribute?.('data-home-full-goal')) {
        ensurePersonal().update(value => { value.homeFullGoalOpen = details.open; });
      }
    }, true);
    host.addEventListener('change', async event => {
      if (!state.settingsOpen) return;
      const field = event.target;
      const attrs = field?.dataset;
      if (!attrs) return;
      if ('mascotCustom' in attrs || 'deskPlateImage' in attrs) {
        const file = field.files?.[0];
        if (!file) return;
        const kind = 'mascotCustom' in attrs ? 'mascot' : 'plate';
        const ticket = ++imageTickets[kind];
        const owner = personal;
        field.value = '';
        try {
          const image = await readLocalImage(file);
          if (ticket !== imageTickets[kind] || owner !== personal || !state.settingsOpen) return;
          if (kind === 'mascot' && readMascotPrefs(browserWindow).skin === 'custom') {
            saveMascotPrefs({ skin: 'custom', customImage: image }, browserWindow);
          } else if (kind === 'plate' && personal.get().firstSheetPlate === 'mascot') {
            if (!personal.setFirstSheetCustomImage(image)) ctx.toast?.('浏览器空间不足，本次可使用该图片。');
            updatePlate();
          }
        } catch (error) { if (ticket === imageTickets[kind]) ctx.toast?.(error.message); }
      }
    });
    const capture = event => {
      if (state.legacyView) return;
      captureCurrentObjectState(event);
    };
    host.addEventListener('keydown', ev => {
      const shortcut = (ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && ev.key?.toLowerCase() === 'k';
      if (ev.defaultPrevented || ev.isComposing || nativeReplyIsComposing(ev.target) || fromEmbeddedConversation(ev) ||
          (!shortcut && (ev.key !== 'Escape' || !state.settingsOpen)) ||
          !host.querySelector('.desk-product:not([hidden])')) return;
      const modal = host.querySelector('.dialog,[aria-modal="true"]');
      if (shortcut) {
        const finder = modal?.querySelector('[data-ide-finder]');
        if (modal && !finder) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.repeat) return;
        if (finder) ctx.closeDialog?.(modal);
        else void act('ide:find');
      } else if (!modal) {
        ev.preventDefault();
        if (!ev.repeat) void act('ide:settings');
      }
    }, true);
    host.addEventListener('keydown', ev => {
      if (ev.defaultPrevented || ev.isComposing || ev.key !== 'Escape' || !attentionOpen ||
          !ev.target.closest?.('[data-ide-attention-list], [data-ide-attention-toggle]')) return;
      ev.preventDefault();
      ev.stopPropagation();
      void act('ide:attention-toggle');
    });
    host.addEventListener('keyup', capture, true);
    host.addEventListener('select', capture, true);
    host.addEventListener('mouseup', capture, true);
    host.addEventListener('focusout', capture, true);
    host.addEventListener('scroll', event => {
      if (state.legacyView || Date.now() < suppressScrollCaptureUntil) return;
      if (event.target?.dataset?.ideScroll) captureCurrentObjectState(event);
      if (event.target?.classList?.contains?.('studio-main')) {
        ensurePersonal().patchObjectState(currentObjectKey(), { scrollTop: event.target.scrollTop });
      }
    }, true);
  }

  function ui() {
    ensurePersonal();
    const canCreateConversation = Boolean(ctx.host?.createConversation && ctx.readDirectory &&
      ['reserve-work-conversation', 'claim-work-conversation', 'record-work-conversation-native', 'bind-work-conversation']
        .every(capability));
    const canCreateWork = capability('create-work');
    const canConfirmResult = capability('confirm-work-result');
    const hostActivity = typeof ctx.hostActivity === 'function' ? ctx.hostActivity() : (ctx.hostActivity ?? null);
    return {
      data, personal, state, commitContinuity, continuityBlock, captureReadScope,
      continuationOwner: () => continuationOwners.get(unresolvedWrites().get('continue-work')),
      skillObservation,
      nativeEnabled: nativeEnabled(), nativeEmbedFor, canDiscussProject: canDiscussProject(), nativeEmbedded: state.nativeEmbedded, nativeView: nativeConversation.model(state.nativeTarget),
      proposalSources: readProposalSources(),
      moduleProposalNotice: moduleProposalNotice(state.nativeTarget, nativeConversation.model(state.nativeTarget)),
      activationDiscoveryNotice: discoveryNotice(activationIntent(state.nativeTarget), data),
      nativeEmbedStatus: embeddedConversation.status(state.nativeTarget),
      nativeProjectPanel: usesNativeProjectPanel(),
      homeProjectDiscussion: () => renderHomeProjectDiscussion(ui()),
      homeDiscussionStatus: homeDiscussionFeedback?.focus === state.focus ? homeDiscussionFeedback.status : null,
      canCreateIndependent: Boolean(ctx.host?.createIndependentConversation && canDiscussProject()),
      projectNativeSeed: state.nativeTarget && personal.get().projectNativeSeeds?.get(state.nativeTarget.sessionId),
      continuousProjectDiscussion: isDiscussion(state.nativeTarget?.sessionId),
      projectProposalSendNotice: proposalSendRecovery && sameSendScope(proposalSendRecovery.scope) &&
        state.nativeTarget?.sessionId === proposalSendRecovery.entry.sessionId ? proposalSendRecovery.notice : '',
      upgradeFeedback: state.upgradeFeedback?.scene === editorSceneKey() ? state.upgradeFeedback : null,
      ctx: {
        ...ctx, hostActivity, canCreateConversation, canCreateWork, canConfirmResult,
        createSkill: skillWriter(ctx.createSkill),
        importSkill: skillWriter(ctx.importSkill),
      },
      identity,
      capability,
      renderWork: () => renderWork(ui()),
      renderModuleWorkspace: moduleId => renderModuleWorkspace(ui(), moduleId),
      openModule: moduleId => focusModule(moduleId),
      openWork: (workId, tab) => focusWork(workId, tab),
      rememberConversation,
      goSurface,
      showRecord: showRecordDialog,
      renderProjectImport: projectImport.section,
      renderModuleDocuments: projectImport.moduleSection,
      readModuleRecords,
      canOpenCrossPlatformConversation: canOpenCrossPlatformConversation(),
      canSaveCrossPlatformHandoff,
      crossPlatformSessionOrigin,
      setModuleEvidence: evidence => { evidenceScene = { ...evidence, key:moduleEvidenceKey() }; },
      moduleRecordReader: () => moduleReader?.scene === moduleEvidenceKey() ? moduleReader : null,
      renderProjectImportAnalysis: projectImport.analysisCard,
      hasProjectImport: projectImport.available,
      action: value => 'module-ide:' + value,
      render: () => ctx.render?.(),
    };
  }

  function skillWriter(write) {
    const scope = data.scope();
    const current = () => scope?.projectId && scope.storeId && ctx.projectImportLive?.() !== false &&
      !data.readState().stale && !data.readState().forbidden && writeScopeCurrent(scope);
    if (typeof write !== 'function' || !current()) return undefined;
    return input => {
      if (!current()) throw new Error('项目连接已变化，请刷新后重试。');
      return write(input);
    };
  }

  function saveViewState() {
    if (personalScope !== 'unbound') {
      personal.setSurface(state.surface);
      personal.setFocus(state.focus);
    }
  }

  function pushTab(tab) {
    if (!tab?.id) return;
    try { personal.openTab(tab); } catch { /* best effort */ }
  }

  // ---------------------------------------------------------------------
  // Navigation & Deterministic State Restoration
  // ---------------------------------------------------------------------

  function location() {
    if (!data.scope() || state.legacyView || !IDE_VIEWS.has(state.surface)) return null;
    return {
      scope: personalScope,
      surface: state.surface,
      focus: { ...state.focus },
      sessionId: state.selectedSessionId,
      ...(state.focus.projectIntake ? { ownerSessionId: ctx.currentConversationId } : {}),
      ...(state.surface === 'modules' && state.focus.level === 'module' ? { dockSessionId: state.dockSessionId } : {}),
      lensModuleId: state.lensModuleId, versionDiffOpen: state.versionDiffOpen,
      execModuleFilter: state.execModuleFilter,
      execWorkId: state.execWorkId,
      versionWorkId: state.versionWorkId,
      ...(state.surface === 'project-skills' && skillObservation ? { skillObservationRef: skillObservation.ref } : {}),
    };
  }

  // Resolve inside the original region. The home card and drawer use the same
  // action, and two observations can open different turns of one conversation.
  function businessReturnScope() {
    const scope = data.scope();
    return scope && JSON.stringify([scope.projectId, scope.storeId, personalHost, ctx.hostProject?.directory ?? null]);
  }

  function portalControl(button) {
    let region = ['.desk-settings', '[data-governance-kind]', '.ide-governance-hud', '.desk-conversation-tools']
      .find(selector => button?.closest?.(selector));
    let businessScope;
    if (!region && /^module-ide:ide:(?:open-(?:module|work|work-details|work-diff|conversation|execution|module-execution)|ontology:versions):/.test(button?.dataset?.action)) {
      region = ['.desk-workspace-works', '#desk-module-tree', '[data-conversation-status]', '.desk-work-details', '.desk-module-impact', '.desk-track-readout',
        '.desk-home-resume', '.desk-progress-pending', '.desk-focus', '.desk-change-pulse', '[data-arch-canvas]']
        .find(selector => button.closest?.(selector));
      if (!region && button.closest?.('[data-home-requirement-row]') && button.closest('.desk-targets')) region = '.desk-targets';
      if (region) businessScope = businessReturnScope();
    }
    const file = button?.dataset?.governanceSource;
    if (region && button?.matches?.('[data-governance-archive-disclosure] > summary')) {
      return { region, selector: region + ' [data-governance-archive-disclosure] > summary', index: 0 };
    }
    if (!region || !(file || button.dataset?.action)) return null;
    let container = region;
    if (businessScope) {
      for (const key of ['data-home-work-id', 'data-home-requirement-row', 'data-directory-session', 'data-canvas-work', 'data-circuit-detail', 'data-change-origin']) {
        const row = button.closest?.('[' + key + ']');
        if (row && button.closest(region)?.contains?.(row) !== false) container += ' [' + key + '="' + cssEscape(row.getAttribute(key)) + '"]';
      }
    }
    let selector = container + (file ? ' [data-governance-source="' + cssEscape(file) + '"]'
      : ' [data-action="' + cssEscape(button.dataset.action) + '"]');
    for (const name of ['data-source-turn', 'data-work-id', 'data-module-id', 'data-attempt-id']) {
      if (button.hasAttribute?.(name)) selector += '[' + name + '="' + cssEscape(button.getAttribute(name)) + '"]';
    }
    if (region === '#desk-module-tree') {
      const workControl = ['.desk-tree-work-link', '.desk-tree-work-detail'].find(kind => button.matches?.(kind));
      if (workControl) selector += workControl;
    }
    const matches = Array.from(shellEl()?.querySelectorAll?.(selector) ?? []);
    if (businessScope && (matches.length !== 1 || matches[0] !== button)) return null;
    const requirementRef = region === '.desk-targets' ? data.requirement()?.ref : null;
    return { region, selector, index: Math.max(0, matches.indexOf(button)), ...(businessScope ? { businessScope } : {}),
      ...(requirementRef ? { requirementRef:{...requirementRef} } : {}) };
  }

  function sourceLocation(target) {
    const previous = location();
    if (!previous) return previous;
    const control = portalControl(target);
    if (control?.businessScope) return { ...previous, returnControl: control };
    return target?.closest?.('[data-governance-kind]')
      ? { ...previous, governanceOrigin: state.sceneOrigin, returnControl: control } : previous;
  }

  function prepareFileReturn(path, button) {
    const control = button?.dataset?.governanceSource === path && portalControl(button);
    const ticket = control ? { control, current: captureReadScope(), hidden: false } : null;
    fileReturn = ticket;
    return () => { if (fileReturn === ticket) fileReturn = null; };
  }

  function fileVisibilityChanged(visible) {
    if (!fileReturn) return;
    if (!fileReturn.current()) { fileReturn = null; return; }
    if (!visible) fileReturn.hidden = true;
    else if (fileReturn.hidden) {
      pendingPortalControl = fileReturn.control;
      fileReturn = null;
    }
  }

  function returnTo(origin) {
    const leavingVersions = state.surface === 'project-versions';
    if (!restoreLocation(origin)) return false;
    state.settingsOpen = origin.returnControl?.region === '.desk-settings';
    pendingPortalControl = origin.returnControl ?? null;
    if (ctx.navigate) ctx.navigate(origin.surface, null, { record: false,
      ...(leavingVersions && origin.surface === 'conversations' ? {restoredVersionOrigin:origin} : {}) });
    else ctx.render?.();
    return true;
  }

  function restoreLocation(previous) {
    ensurePersonal();
    if (!previous || !data.scope() || previous.scope !== personalScope || !IDE_VIEWS.has(previous.surface) ||
        previous.returnControl?.businessScope && previous.returnControl.businessScope !== businessReturnScope()) return false;
    captureCurrentObjectState();
    state.surface = previous.surface;
    state.focus = { ...previous.focus };
    state.selectedSessionId = previous.sessionId ?? null;
    if (state.surface === 'modules' && state.focus.level === 'module' && previous.dockSessionId) {
      const scene = scopeParts();
      if (scopedDockSessions(ui(), scene).some(row => row.sessionId === previous.dockSessionId)) {
        state.dockSelections.set(JSON.stringify([scene.moduleId, null]), previous.dockSessionId);
      }
    }
    state.execModuleFilter = previous.execModuleFilter ?? null;
    state.execWorkId = previous.execWorkId ?? null;
    state.versionWorkId = previous.versionWorkId ?? null;
    state.lensModuleId = previous.lensModuleId ?? null;
    state.versionDiffOpen = previous.versionDiffOpen === true;
    state.sceneOrigin = previous.governanceOrigin ?? null;
    state.sourceReturn = null;
    pendingPortalControl = previous.returnControl ?? null;
    state.legacyView = null;
    attentionOpen = false;
    selectSkillObservation(previous.surface === 'project-skills' ? previous.skillObservationRef : null);
    state.shouldRestoreFocus = true;
    saveViewState();
    return true;
  }

  function resumeScene(saved, sessionId) {
    ensurePersonal();
    const route = saved?.scene;
    if (route?.scope === personalScope && route.surface === 'conversations') {
      if (route.focus?.projectIntake) {
        return route.sessionId === route.focus.id && (route.ownerSessionId ?? route.sessionId) === ctx.currentConversationId &&
          canDiscussProject() &&
          restoreLocation(route) ? state.surface : null;
      }
      const scene = resolveConversationScene(ui(), route.sessionId, route.focus);
      if (scene && scene.moduleId === route.focus.moduleId && scene.workId === route.focus.workId && restoreLocation(route)) return state.surface;
    }
    if (route?.scope === personalScope && route.surface === 'modules') {
      const focus = route.focus;
      const available = focus?.level === 'work' ? data.workOf(focus.id)?.moduleId === focus.moduleId && Boolean(data.workOf(focus.id))
        : focus?.level === 'module' && Boolean(data.moduleOf(focus.id));
      if (available && restoreLocation(route)) return state.surface;
    }
    if (!sessionId) return null;
    const session = data.sessionIndex().find(row => row.sessionId === sessionId);
    const works = list(session?.works);
    if (works.length !== 1) return null;
    const work = data.workOf(works[0].id);
    if (!work) return null;
    state.dockSelections.set(JSON.stringify([work.moduleId, work.id]), sessionId);
    restoreLocation({scope:personalScope, surface:'conversations', sessionId, focus:{level:'conversation', id:sessionId, moduleId:work.moduleId, workId:work.id}});
    return state.surface;
  }

  function rememberScene() {
    const recent = ensurePersonal().get().homeLastWork;
    const scene = state.sceneOrigin ?? location();
    return scene && recent && personalHost ? { ...scene, homeWork: { ...recent, host: personalHost } } : scene;
  }

  function restoreHomeWork(saved) {
    const memory = ensurePersonal();
    const scene = saved?.scene;
    const recent = scene?.homeWork;
    if (!personalHost || scene?.scope !== personalScope || recent?.host !== personalHost) return;
    const work = data.workOf(recent.workId);
    if (!work || (recent.sessionId && !list(work.boundSessions).some(binding => binding.sessionId === recent.sessionId))) return;
    memory.update(value => { value.homeLastWork = { workId: work.id, sessionId: recent.sessionId }; });
  }

  function hasRetainedReply(saved) {
    ensurePersonal();
    const route = saved?.scene;
    if (!personalHost || route?.scope !== personalScope) return false;
    const focus = route.focus;
    const hasDraft = scope => Boolean(personal.draft('native-reply', scope) || personal.draft('native-reply-quote', scope));
    if (route.surface === 'modules' && focus?.level === 'module' && route.dockSessionId) {
      return hasDraft([focus.id, null, route.dockSessionId]);
    }
    return Boolean(route.surface === 'conversations' && route.sessionId && focus?.level === 'conversation' &&
      hasDraft([focus.moduleId ?? null, focus.workId ?? null, route.sessionId]));
  }

  function goSurface(view, { previous = location(), resetModule = true, restoreFocus = false, capture = true, fromFinder = false, fromAttention = false, skillObservationRef = null } = {}) {
    if (!IDE_VIEWS.has(view)) return;
    fileReturn = pendingPortalControl = null;
    state.sourceReturn = previous?.returnControl?.businessScope || previous?.returnControl?.region === '[data-governance-kind]' ? previous : null;
    if ((fromFinder || fromAttention) && previous && !Object.hasOwn(previous, 'governanceOrigin') && state.sceneOrigin) {
      previous = { ...previous, governanceOrigin: state.sceneOrigin };
    }
    state.settingsOpen = false;
    attentionOpen = false;
    selectSkillObservation(skillObservationRef);
    state.contextRead = null;
    state.dialoguePage = null;
    if (!Object.values(ontologyViews).includes(view)) state.sceneOrigin = null;
    if (capture) captureCurrentObjectState();
    if (view === 'overview' || state.focus.workspaceDiscussion) {
      resumeSelectedDiscussion = false;
      state.focus = { level: 'project' };
      state.selectedSessionId = null;
    }
    if (view === 'modules' && resetModule) state.focus = { level: 'project' };
    state.legacyView = null;
    state.surface = view;
    if (view !== 'conversations') watchProjectProposalSend();
    state.error = null;
    state.shouldRestoreFocus = Boolean(restoreFocus);
    state.restoredEditorFocus = false;
    saveViewState();
    const navigation = ctx.navigate ? ctx.navigate(view, previous, { fromFinder, fromAttention }) : ctx.render?.();
    if (!restoreFocus) focusTitle();
    return navigation;
  }

  function openOntology(kind, moduleId, workId, { target, fromAttention = false, skillObservationRef = null } = {}) {
    if (!Object.hasOwn(ontologyViews, kind)) return;
    ensurePersonal();
    const previous = sourceLocation(target);
    const governanceOrigin = state.sceneOrigin;
    if (!scopeParts().governed) state.sceneOrigin = previous && { ...previous, returnControl: previous.returnControl ?? portalControl(target) };
    const origin = kind === 'versions' && previous?.surface === 'conversations' ? state.sceneOrigin : previous;
    state.lensModuleId = moduleId || null;
    state.versionWorkId = workId || (state.focus.level === 'conversation' && state.focus.moduleId === moduleId ? state.focus.workId : null) || (state.focus.level === 'work' && data.workOf(state.focus.id)?.moduleId === moduleId ? state.focus.id : null);
    state.versionDiffOpen = Boolean(state.versionWorkId);
    return goSurface(ontologyViews[kind], {previous: fromAttention && previous ? { ...previous, governanceOrigin } : origin,
      resetModule:false, capture:false, fromAttention, skillObservationRef, restoreFocus:Boolean(skillObservationRef)});
  }

  function focusModule(moduleId, fromFinder = false, previous = location()) {
    if (!moduleId) return goSurface('modules');
    captureCurrentObjectState();
    state.selectedSessionId = null;
    state.focus = { level: 'module', id: moduleId };
    const module = data.moduleOf(moduleId);
    if (module) {
      pushTab({
        kind: 'module',
        id: moduleId,
        label: module.name || module.title || '模块',
        detail: modulePathText(module, data.moduleIndex().byId),
      });
    }
    goSurface('modules', { previous, resetModule: false, restoreFocus: true, capture: false, fromFinder });
  }

  function focusWork(workId, tab, fromFinder = false, fromAttention = false, previous = location()) {
    captureCurrentObjectState();
    const work = data.workOf(workId);
    if (work && tab !== 'details') {
      const scene = { moduleId: work.moduleId, work };
      const sessions = nativeEnabled() ? scopedDockSessions(ui(), scene) : deskSessions(ui(), scene);
      const preferred = state.dockSelections.get(JSON.stringify([work.moduleId,workId]));
      const first = sessions.find(row => row.sessionId === preferred) ?? (nativeEnabled()
        ? defaultNativeSession(sessions) : sessions.find(row => !row.attemptId) ?? sessions[0]);
      if (first) return focusConversation(first.sessionId, { moduleId: work.moduleId, workId }, fromFinder, fromAttention, previous);
    }
    const savedObj = ensurePersonal().objectState('work:' + workId);
    const section = tab || savedObj.workTab || personal.get().workTabs?.[workId] || 'overview';
    state.focus = { level: 'work', id: workId, tab: section, moduleId: work?.moduleId };
    if (work) {
      ensurePersonal().update(value => { value.homeLastWork = { workId }; });
      pushTab({
        kind: 'work',
        id: workId,
        label: work.title ?? '未命名工作',
        detail: modulePathText(data.moduleOf(work.moduleId), data.moduleIndex().byId),
        key: 'work:' + workId,
      });
      ensurePersonal().patchObjectState('work:' + workId, { workTab: section });
    }
    goSurface('modules', { previous, resetModule: false, restoreFocus: true, capture: false, fromFinder, fromAttention });
  }

  function rememberConversation(sessionId) {
    const session = data.sessionOf(sessionId);
    if (session) {
      pushTab({
        kind: 'conversation',
        id: sessionId,
        label: personal.label(sessionId) || sessionLabel(session),
        detail: modulePathText(session.module, data.moduleIndex().byId),
        key: 'conversation:' + sessionId,
      });
    }
  }

  async function createIndependentProjectSession(store, scope) {
    if (!ctx.host?.createIndependentConversation || !writeScopeCurrent(scope)) return null;
    const intentKey = 'xiaobai:project-session-intent:' + JSON.stringify([personalHost, scope.projectId, scope.storeId]);
    const local = store.get();
    if (local.projectNativeCreation) return local.projectNativeCreation;
    const request = (async () => {
      let intent = local.projectNativeCreationId;
      if (!intent) {
        try { intent = browserWindow?.sessionStorage?.getItem(intentKey); } catch { /* In-memory recovery remains available. */ }
      }
      if (!/^[a-f0-9-]{36}$/i.test(intent ?? '')) intent = null;
      const reconcile = Boolean(intent);
      intent ??= globalThis.crypto.randomUUID();
      local.projectNativeCreationId = intent;
      try { browserWindow?.sessionStorage?.setItem(intentKey, intent); } catch { /* In-memory recovery remains available. */ }
      const clearIntent = () => {
        local.projectNativeCreationId = null;
        try { browserWindow?.sessionStorage?.removeItem(intentKey); } catch { /* An old ID can still be reconciled. */ }
      };
      let created;
      try { created = await ctx.host.createIndependentConversation({ clientIntentId: intent, reconcile }); }
      catch (error) {
        if (!reconcile && error?.creationNotAttempted) clearIntent();
        throw error;
      }
      if (typeof created !== 'string' || !created || !writeScopeCurrent(scope) || !await verifyNative(created, true) ||
          !writeScopeCurrent(scope)) return null;
      clearIntent();
      return created;
    })();
    local.projectNativeCreation = request;
    try { return await request; }
    finally { if (local.projectNativeCreation === request) local.projectNativeCreation = null; }
  }

  async function projectProposalSession(store, scope, live, label) {
    const rows = data.availableNativeSessions({ moduleId: null, workId: null }).filter(row =>
      !row.boundWorkIds.length && !row.boundModuleIds.length &&
      !['running', 'waiting', 'approval', 'question', 'plan-review'].includes(row.activity) &&
      !['native-reply', 'native-reply-quote', 'dock'].some(key => store.draft(key, [null, null, row.sessionId]).trim()));
    const chosen = store.get().explicitProjectProposalSession;
    const preferred = rows.find(row => row.sessionId === chosen) ?? rows.find(row => {
      const seed = store.get().projectNativeSeeds?.get(row.sessionId);
      return seed?.auto && seed.label === label && !seed.pending;
    });
    if (preferred && await verifyNative(preferred.sessionId, true, true) && live()) return preferred.sessionId;
    if (!live()) return null;
    // A failed or uncertain creation must never redirect a proposal to another conversation.
    if (ctx.host?.createIndependentConversation) {
      const created = await createIndependentProjectSession(store, scope);
      if (!created && live() && store.get().projectNativeCreationId) {
        throw Object.assign(new Error('Unconfirmed project conversation'), { creationUnconfirmed: true });
      }
      return created;
    }
    if (rows.length === 1 && await verifyNative(rows[0].sessionId, true, true) && live()) return rows[0].sessionId;
    if (live()) throw new Error('请在工作台对话中选定一个项目会话，再回到项目发起提议，或恢复独立会话连接。');
    return null;
  }

  async function discussProject(seedText = '', { allowEmptyIntake = false, sessionId, nativeProjectPanel = false,
    createIndependent = false, seedLabel, requirementRef, proposalAction, proposalPurpose, inWorkspace = false } = {}) {
    if (!canDiscussProject() || !(allowEmptyIntake || data.projection()?.intake)) return false;
    const scope = data.scope();
    const store = ensurePersonal();
    const current = captureReadScope();
    const live = () => canDiscussProject() && writeScopeCurrent(scope) && current() &&
      (!inWorkspace || state.surface === 'overview' && !state.legacyView && ctx.isHostVisible?.() !== false);
    const prior = state.focus.projectIntake ? state.selectedSessionId : null;
    const autoSend = Boolean(proposalAction);
    let target = sessionId;
    if (!target && autoSend) {
      target = await projectProposalSession(store, scope, live, seedLabel);
      if (!target) return false;
    }
    if (!target && !createIndependent) {
      const rows = data.availableNativeSessions({ moduleId: null, workId: null });
      const priorSeed = prior && store.get().projectNativeSeeds?.get(prior);
      if (priorSeed && !priorSeed.sent && seedText && await verifyNative(prior, true)) target = prior;
      if (!target && nativeMountAvailable) {
        for (const row of rows) {
          if (!live()) return false;
          if (row.isCurrentHost || row.boundWorkIds.length || row.boundModuleIds.length ||
              ['running', 'waiting', 'approval', 'question', 'plan-review'].includes(row.activity) ||
              ctx.nativeConversation.canMount?.(row.sessionId) !== true) continue;
          const editor = [null, null, row.sessionId];
          const hasDraft = ['native-reply', 'native-reply-quote', 'dock'].some(key => store.draft(key, editor).trim());
          if (hasDraft) continue;
          if (await verifyNative(row.sessionId, true, Boolean(seedText))) { target = row.sessionId; break; }
        }
      }
    }
    if (!target && live() && (createIndependent || nativeMountAvailable && Boolean(seedText)) && ctx.host?.createIndependentConversation) {
      try { target = await createIndependentProjectSession(store, scope); }
      catch (error) {
        if (live()) ctx.toast?.(error?.creationUnconfirmed ? '原建会结果待核对，可在对话区重试核对。' : error?.message || '暂时无法新建独立原生对话。');
      }
      if (!target && createIndependent) return false;
    }
    target ??= ctx.currentConversationId;
    if (!live() || !await verifyNative(target, Boolean(seedText)) || !live()) return false;
    const seed = typeof seedText === 'function' ? await seedText({sessionId: target}) : seedText;
    if (!live()) return false;
    captureCurrentObjectState();
    const previous = location();
    let dispatchSeed;
    if (seed) {
      const seeds = store.get().projectNativeSeeds ??= new Map();
      const previousSeed = seeds.get(target);
      if ((previousSeed?.text !== seed || autoSend) && !previousSeed?.pending) {
        dispatchSeed = { text: seed, label: seedLabel, requirementRef, auto: autoSend, proposalAction, proposalPurpose };
        seeds.set(target, dispatchSeed);
      }
    }
    if (autoSend && !dispatchSeed) return false;
    state.focus = { level: inWorkspace ? 'project' : 'conversation', id: target, moduleId: null, workId: null, projectIntake: true,
      ...(nativeProjectPanel ? {nativeProjectPanel: true} : {}), ...(inWorkspace ? {workspaceDiscussion: true} : {}) };
    state.selectedSessionId = target;
    state.execModuleFilter = null;
    state.sourceTurn = null;
    state.dockSelections.set(JSON.stringify([null, null]), target);
    if (autoSend) projectProposalDispatch = { seed: dispatchSeed, focus: state.focus, scope, sessionId: target };
    if (inWorkspace) {
      saveViewState();
      ctx.render?.();
    } else goSurface('conversations', { previous, capture: false, restoreFocus: true });
    if (autoSend) watchProjectProposalSend();
    return true;
  }

  async function openProjectDiscussion(inWorkspace = false) {
    if (!canDiscussProject() || startingDiscovery) return;
    if (inWorkspace && state.surface !== 'overview') return;
    if (inWorkspace && state.focus.workspaceDiscussion && state.nativeTarget) {
      ctx.focus?.('[data-home-project-discussion] [data-desk-reading-target="transcript"]', 'nearest');
      return;
    }
    const scope = data.scope();
    const focus = state.focus;
    const current = () => state.focus === focus && writeScopeCurrent(scope) &&
      (!inWorkspace || state.surface === 'overview' && !state.legacyView && ctx.isHostVisible?.() !== false);
    const setStatus = status => {
      if (!inWorkspace || !current()) return;
      homeDiscussionFeedback = {focus, status};
      ctx.render?.();
    };
    startingDiscovery = true;
    try {
      setStatus('opening');
      if (!ctx.host?.openProjectDiscussion) {
        const sameScene = captureReadScope();
        const opened = await discussProject('', { allowEmptyIntake: true, nativeProjectPanel: true });
        if (!opened && sameScene() && current()) {
          setStatus('failed');
          ctx.toast?.('暂时无法核对当前会话与此项目的关联。请刷新当前视图，再打开项目对话。');
        }
        return;
      }
      const id = await projectDiscussionId(scope.projectId, scope.storeId);
      if (!current()) return;
      const opened = await ctx.host.openProjectDiscussion(id);
      if (!current()) return;
      if (opened !== id) {
        setStatus('failed');
        return;
      }
      const sendScope = proposalSendScope(scope);
      const pending = proposalSends.load(sendScope, 'discussion');
      if (pending.entry?.sessionId === id) proposalSendRecovery = { scope: sendScope, purpose: 'discussion',
        entry: pending.entry, notice: '正在核对上一条消息的发送结果。' };
      if (await discussProject('', { allowEmptyIntake: true, sessionId: id, nativeProjectPanel: true, inWorkspace })) {
        void watchProposalSendRecovery();
        if (inWorkspace) ctx.focus?.('[data-home-project-discussion] [data-desk-reading-target="transcript"]', 'nearest');
      } else if (current()) {
        setStatus('failed');
        ctx.toast?.('项目对话暂不可读，请核对宿主连接。');
      }
    } catch (error) {
      setStatus('failed');
      if (current()) ctx.toast?.(error?.message || '项目对话暂不可用。');
    } finally {
      startingDiscovery = false;
      if (homeDiscussionFeedback?.focus === focus && homeDiscussionFeedback.status === 'opening') {
        homeDiscussionFeedback = null;
        if (current()) ctx.render?.();
      }
    }
  }

  async function resumeHomeDiscussion(host) {
    if (state.surface !== 'overview' || state.focus.level !== 'project' || state.focus.workspaceDiscussion ||
        state.legacyView || ctx.isHostVisible?.() === false || !canDiscussProject() ||
        !nativeMountAvailable || !ctx.host?.openProjectDiscussion || data.requirement() && !resumeSelectedDiscussion || startingDiscovery ||
        !host?.querySelector?.('[data-home-project-discussion]')) return;
    const advertised = data.availableNativeSessions().map(row => row.sessionId).filter(isDiscussion);
    const candidates = JSON.stringify(advertised.sort());
    const focus = state.focus;
    if (!advertised.length || checkedHomeDiscussion?.focus === focus && checkedHomeDiscussion.candidates === candidates) return;
    checkedHomeDiscussion = {focus, candidates};
    const scope = data.scope();
    const id = await projectDiscussionId(scope.projectId, scope.storeId);
    if (state.focus !== focus || startingDiscovery || state.legacyView || state.surface !== 'overview' ||
        !writeScopeCurrent(scope) || !advertised.includes(id)) return;
    // Rendering may resume an existing discussion. Only the explicit open action may create one.
    await discussProject('', { allowEmptyIntake: true, nativeProjectPanel: true, sessionId: id, inWorkspace: true });
  }

  function focusConversation(sessionId, hints = {}, fromFinder = false, fromAttention = false, previous = location()) {
    const scene = resolveConversationScene(ui(), sessionId, hints);
    if (!scene) { ctx.toast?.('当前项目暂时无法读取这段对话。'); return; }
    captureCurrentObjectState();
    state.focus = { level:'conversation', id:sessionId, moduleId:scene.moduleId, workId:scene.workId, attemptId:scene.attemptId ?? null };
    state.dockSelections.set(JSON.stringify([scene.moduleId, scene.workId]), sessionId);
    state.selectedSessionId = sessionId || null;
    personal.update(value => {
      value.conversationSelection = sessionId || null;
      if (list(scene.work?.boundSessions).some(binding => binding.sessionId === sessionId)) {
        value.homeLastWork = { workId: scene.work.id, sessionId };
      }
    });
    rememberConversation(sessionId);
    goSurface('conversations', { previous, restoreFocus: true, capture: false, fromFinder, fromAttention });
  }

  function focusTitle() {
    queueMicrotask(() => {
      if (state.restoredEditorFocus) return;
      try { ctx.focus?.(scopeParts().governed ? '.ide-gov-page-head h1' : '.wsh-title, .ide-page-head h1, .studio-page-head h1', 'nearest'); } catch { /* best effort */ }
    });
  }

  function restoreLegacy(view, route) {
    captureCurrentObjectState();
    state.legacyView = view;
    state.legacyRoute = route ?? null;
    ctx.openLegacy?.(view, route ?? null);
  }

  function surfaceMarkup(name) {
    const surfaceUi = { ...ui(), hasDesktopProjectSwitcher: true };
    if (name === 'overview') return renderHome(surfaceUi);
    if (name === 'modules') return renderModules(surfaceUi);
    if (name === 'conversations') return renderConversations(surfaceUi);
    if (name === 'execution') return renderExecution(surfaceUi);
    const kind = Object.keys(ontologyViews).find(key => ontologyViews[key] === name);
    if (kind) return renderGovernance(surfaceUi, kind, state.lensModuleId);
    return null;
  }

  function nativeTarget(dock = desktopDock(ui())) {
    if (!dock?.native || !dock.session?.sessionId || state.legacyView) return null;
    const scope = data.scope();
    const read = data.readState();
    if (!scope || read.forbidden || read.stale) return null;
    const scene = scopeParts();
    const editor = [scene.moduleId, scene.work?.id ?? null, dock.session.sessionId];
    return { key: JSON.stringify([personalHost, scope.projectId, scope.storeId, state.surface, ...editor]),
      sessionKey: JSON.stringify([personalHost, scope.projectId, scope.storeId, dock.session.sessionId]),
      sessionId: dock.session.sessionId, editor, retain: Boolean(personalHost) };
  }

  async function sendNativeReply(sessionId) {
    if (state.nativeEmbedded) return;
    const target = nativeTarget();
    if (target?.sessionId !== sessionId) return;
    const editor = () => shellEl()?.querySelector?.('[data-native-reply]');
    if (nativeReplyIsComposing(editor())) return;
    const store = personal;
    const draft = store.draft('native-reply', target.editor);
    const quote = store.draft('native-reply-quote', target.editor);
    const text = nativeReplyText(draft, quote);
    const clear = () => {
      const field = editor();
      if (field?.dataset.nativeEditorKey === target.key && nativeReplyIsComposing(field)) return;
      if (store.draft('native-reply', target.editor) !== draft || store.draft('native-reply-quote', target.editor) !== quote) return;
      store.setDraft('native-reply', '', target.editor);
      store.setDraft('native-reply-quote', '', target.editor);
    };
    const follow = () => { state.followNativeHistory = target.key; };
    await nativeConversation.send(target, text, clear, follow);
  }

  async function sendProjectSeed(sessionId) {
    const target = nativeTarget();
    const seed = ensurePersonal().get().projectNativeSeeds?.get(sessionId);
    const view = nativeConversation.model(target);
    if (!state.focus.projectIntake || target?.sessionId !== sessionId || !seed || seed.sent || seed.pending ||
        !view?.canSend || view.running || view.sending || view.blocked) return;
    const intent = activationIntent(target);
    const projection = data.projection();
    if (seed.auto && (!homeActionWritable(ui(), seed.proposalAction) || continuityBlock(seed.proposalAction))) {
      seed.notice = '项目连接或权限已更新。请核对后重新发起提议。';
      seed.retry = false;
      ctx.render?.();
      return;
    }
    const samePin = (expected, observed) => expected == null && observed == null || sameRef(expected, observed);
    if ((seed.requirementRef && !sameRef(seed.requirementRef, projection?.requirement?.ref)) ||
        (seed.auto && intent?.prompt === seed.text && (!samePin(intent.baseRef, projection?.requirement?.ref) ||
          !samePin(intent.intakeRef, projection?.intake?.ref)))) {
      seed.notice = '项目依据已更新，请从项目首页重新发起提议。';
      seed.retry = false;
      ctx.render?.();
      return;
    }
    const purpose = seed.proposalPurpose;
    const scope = proposalSendScope(data.scope());
    const anchor = purpose && proposalSendAnchor(seed.text);
    let entry = anchor ? { sessionId, anchor } : null;
    if (purpose && (!entry || !proposalSends.change(scope, purpose, null, entry))) {
      seed.notice = '无法保存可恢复的发件记录。可以在当前项目对话中继续。';
      seed.retry = false;
      ctx.render?.();
      return;
    }
    const clearJournal = () => !entry || proposalSends.change(scope, purpose, anchor, null);
    const result = await nativeConversation.send(target, seed.text, () => {
      clearJournal();
      seed.sent = true;
      seed.pending = false;
    }, () => {
      seed.pending = true;
      if (intent?.prompt === seed.text) discoveryJournal?.save(intent);
    }, entry ? requestId => {
      const updated = { ...entry, requestId };
      if (!proposalSends.change(scope, purpose, anchor, updated)) return false;
      entry = updated;
      return true;
    } : undefined);
    const noSend = !result || result.notAttempted === true;
    if (entry && noSend) {
      const cleared = clearJournal();
      seed.retry = cleared && Boolean(result);
      if (!cleared) seed.notice = '未发送提议，标签页暂无法清理发件记录。可以在当前项目对话中继续。';
    }
    if ((!entry && result && !result.accepted && !result.uncertain) || entry && noSend) intent?.recovery?.consume(intent);
    const unresolved = entry ? !noSend && !result?.accepted : result?.uncertain;
    if (entry && unresolved) {
      seed.notice = '提议发送结果待核对，请查看原对话。';
      proposalSendRecovery = { scope, purpose, entry, notice: seed.notice };
      watchProposalSendRecovery();
    }
    if (!unresolved) seed.pending = false;
    if (target.key === nativeTarget()?.key) ctx.render?.();
  }

  function setNativeReplyQuote(messageId) {
    if (state.nativeEmbedded) return;
    const target = nativeTarget();
    if (!target) return;
    const draftKey = 'native-reply-quote';
    let quote = '';
    if (messageId != null) {
      const model = nativeConversation.model(target);
      if (!model?.canSend) return;
      quote = nativeReplyQuote(model.messages.find(message => message.id === messageId));
      if (!quote) return;
    }
    personal.setDraft(draftKey, quote, target.editor);
    ctx.render?.();
    ctx.focus?.('[data-native-reply]', 'nearest');
  }

  function view(name) {
    projectMenuPosition = null;
    if (!IDE_VIEWS.has(name) || state.legacyView === name) {
      nativeConversation.stop();
      embeddedConversation.stop();
      return null;
    }
    if (state.legacyView && state.legacyView !== name) state.legacyView = null;
    try {
      const workspace = data.workspace();
      if (workspace?.projectContinuity && (!data.scope() ||
          ['works','businessModules'].some(key => workspace.projectContinuity[key] != null && !Array.isArray(workspace.projectContinuity[key])))) {
        throw new Error('项目快照的格式或来源无法核对，请重新读取。');
      }
      ensurePersonal();
      if (!restoredSurface && data.scope()) {
        restoredSurface = true;
        const saved = personal.get();
        if (saved.savedView && saved.surface && saved.surface !== name && IDE_VIEWS.has(saved.surface)) {
          const scope = personalScope;
          queueMicrotask(() => { if (personalScope === scope) ctx.navigate?.(saved.surface, null, { record: false }); });
        }
      } else if (data.scope() && state.surface !== name) {
        state.surface = name;
        state.sourceReturn = pendingPortalControl = null;
        selectSkillObservation(null);
        saveViewState();
      }
        observeReadScene();
      const previousScene = shellEl()?.querySelector?.('.ide-app');
      const active = activeElementInShell();
      if (previousScene?.dataset.ideSurface === name) projectMenuPosition = captureProjectMenu(shellEl(), active);
      const sameScene = previousScene && displayedOwnsEditor(previousScene, currentObjectKey());
      if (!pendingPortalControl && sameScene && ctx.isHostVisible?.() !== false && active) {
        pendingPortalControl = portalControl(active);
      }
      if (state.sourceTurn) state.sourceTurn.focusedBeforeRender = sameScene && active?.dataset?.historyTurn === String(state.sourceTurn.turn);
      const liveHistory = sameScene && previousScene.querySelector?.('[data-native-history-status="ready"]');
      if (sameScene && (liveHistory || active?.dataset?.ideFocusKey)) {
        // A host status update can redraw between two transcript events, even
        // before the browser delivers the scroll event from the last render.
        captureCurrentObjectState();
        if (active?.dataset?.ideFocusKey) state.shouldRestoreFocus = true;
      }
      attentionFocus = sameScene && active?.matches?.(attentionControl) ? active.dataset.action : null;
      if (sameScene) captureSkillObservation();
      skillObservationFocused = sameScene && Boolean(active?.matches?.(skillObservationTarget));
      isRendering = true;
      suppressScrollCaptureUntil = Date.now() + 120;
      const scene = scopeParts();
      const dock = desktopDock(ui(), scene);
      state.dockSessionId = dock?.session?.sessionId ?? null;
      if (state.dockSessionId) state.dockSelections.set(JSON.stringify([scene.moduleId, scene.work?.id ?? null]), state.dockSessionId);
      state.nativeTarget = nativeTarget(dock);
      const embedStatus = embeddedConversation.status(state.nativeTarget);
      const seed = state.focus.projectIntake && personal.get().projectNativeSeeds?.get(state.dockSessionId);
      state.nativeEmbedded = nativePanelRequired || usesNativeProjectPanel() || (nativeEmbedFor(state.dockSessionId) &&
        (typeof ctx.nativeConversation?.read !== 'function' || ['loading', 'ready'].includes(embedStatus)));
      nativeConversation.activate(usesNativeProjectPanel() ? state.nativeTarget :
        state.nativeEmbedded && (!seed || seed.sent) ? proposalTarget() : state.nativeTarget);
      observeReadScene();
      if (state.dialoguePage && !state.dialoguePage.current()) state.dialoguePage = null;
      if (state.contextRead && !state.contextRead.current()) state.contextRead = null;
      const markup = surfaceMarkup(name);
      if (markup == null) { isRendering = false; return null; }
      return `<div class="ide-app" data-ide-surface="${escape(name)}" data-object-key="${escape(currentObjectKey())}" data-editor-scene="${escape(editorSceneKey())}">${renderDesktop({ ...ui(), attention: readAttention() }, markup)}</div>`;
    } catch (error) {
      nativeConversation.stop();
      embeddedConversation.stop();
      isRendering = false;
      state.error = error?.message ?? String(error);
      return `<div class="ide-app" data-ide-error role="alert" data-ide-surface="${escape(name)}">
        ${pageHead({ title: '界面渲染遇到问题', lead: '可以重新读取当前快照，或返回项目主页。' })}
        ${unavailableState('这个工作面暂不可显示', {
          reason: state.error,
          action: actionButton('返回项目主页', 'ide:surface:overview', { kind: 'solid' }) + actionButton('重新读取', 'ide:refresh', { kind: 'ghost' }),
        })}
      </div>`;
    }
  }

  // ---------------------------------------------------------------------
  // End-to-End Continuity Write Protocol (Matches DSH continuity.py)
  // ---------------------------------------------------------------------

  const uncertainWrite = '提交结果待核对，请先刷新确认。';
  const returnToSession = '当前会话已失去写入权限，请切换回原会话后继续。';
  const upgradeStorageUnavailable = '当前环境无法保留原操作记录，升级尚未提交。请重新打开项目后继续。';
  const unresolvedWrites = () => personal.get().unresolvedWrites;
  const isWriteDenied = error => [401, 403].includes(error?.status) || ['HOST_SESSION_CHANGED', 'FORBIDDEN',
    'PERMISSION_DENIED', 'MEMBER_TERM_ENDED'].includes(error?.code);

  const upgradeSteps = intent => intent.existingWorkId ? [PREPARE_STEP] : UPGRADE_STEPS;

  // Host operation references survive remounts. The authenticated receipt and
  // the exact project snapshot establish progress.
  function upgradeJournal() {
    const scope = data.scope();
    if (!scope) return null;
    const owner = personal;
    const local = owner.get();
    const sourceSession = ctx.currentConversationId;
    const storageKey = ctx.recoverOperations && !data.isPreview() && WORKBENCH_ID.test(sourceSession ?? '')
      ? 'xiaobai:conversation-upgrades:' + JSON.stringify([scope.projectId, scope.storeId, sourceSession]) : null;
    if (!local.sessionUpgrades) {
      local.sessionUpgrades = new Map();
      if (storageKey) {
        try {
          for (const row of list(JSON.parse(browserWindow?.localStorage?.getItem(storageKey) ?? 'null'))) {
            if (!WORKBENCH_ID.test(row?.sessionId ?? '') || !WORKBENCH_ID.test(row?.moduleId ?? '')) continue;
            if (row.existingWorkId != null && !WORKBENCH_ID.test(row.existingWorkId)) continue;
            const intent = { sessionId: row.sessionId, moduleId: row.moduleId, existingWorkId: row.existingWorkId,
              keys: new Map(), confirmed: new Set(), workRef: null, busy: false };
            for (const step of upgradeSteps(intent)) {
              const key = row.operations?.[step];
              if (!ORIGINAL_OPERATION_REF.test(key ?? '')) break;
              intent.keys.set(step, key);
            }
            if (intent.keys.size) local.sessionUpgrades.set(row.sessionId, intent);
          }
        } catch { /* the authenticated Store still arbitrates outstanding operations */ }
      }
    }
    return { scope, owner, intents: local.sessionUpgrades, storageKey };
  }

  function saveUpgrade(journal, intent) {
    if (!journal.storageKey) return false;
    try {
      const storage = browserWindow?.localStorage;
      if (!storage) return false;
      const rows = list(JSON.parse(storage.getItem(journal.storageKey) ?? 'null')).filter(row => row?.sessionId !== intent.sessionId);
      if (journal.intents.get(intent.sessionId) === intent && intent.keys.size) {
        rows.push({ sessionId: intent.sessionId, moduleId: intent.moduleId, existingWorkId: intent.existingWorkId || undefined,
          operations: Object.fromEntries(intent.keys) });
      }
      const encoded = rows.length ? JSON.stringify(rows) : null;
      if (encoded) storage.setItem(journal.storageKey, encoded);
      else storage.removeItem(journal.storageKey);
      return storage.getItem(journal.storageKey) === encoded;
    } catch { return false; }
  }

  function existingUpgradeWork(intent, scope) {
    const work = data.workOf(intent.existingWorkId);
    const binding = list(work?.boundSessions).find(row => row.sessionId === intent.sessionId);
    if (work?.moduleId !== intent.moduleId || !exactRef(work.ref, scope.projectId, 'project_work') ||
        !exactRef(binding?.ref, scope.projectId, 'project_work_native_binding') ||
        binding.ref.object_id !== intent.sessionId || ![work.ref.digest, binding.ref.digest].every(digest => /^[a-f0-9]{64}$/.test(digest))) {
      return null;
    }
    return work.ref;
  }

  function sameReceiptRef(actual, projected, projectId) {
    return exactRef(projected, projectId) && /^[a-f0-9]{64}$/.test(projected.digest) &&
      ['project_id', 'object_type', 'object_id', 'revision_id'].every(field => actual?.[field] === projected[field]) &&
      (actual.digest == null || actual.digest === projected.digest);
  }

  function confirmUpgradeStep({ scope, owner }, intent, action, receipt) {
    const latest = data.scope();
    if (latest?.projectId !== scope.projectId || latest?.storeId !== scope.storeId || data.readState().stale) return false;
    const refs = list(receipt?.object_refs);
    if (action === 'create-work') {
      const created = refs.filter(ref => ref?.object_type === 'project_work');
      const work = created.length === 1 ? data.workOf(created[0].object_id) : null;
      if (work?.moduleId !== intent.moduleId || !sameReceiptRef(created[0], work.ref, scope.projectId)) return false;
      intent.workRef = work.ref;
    } else if (action === 'bind-work-conversation') {
      const work = data.workOf(intent.workRef?.object_id);
      const binding = list(work?.boundSessions).find(row => row.sessionId === intent.sessionId);
      if (work?.moduleId !== intent.moduleId || !refs.some(ref => ref?.object_type === 'project_work_native_binding' &&
          ref.object_id === intent.sessionId && sameReceiptRef(ref, binding?.ref, scope.projectId))) return false;
      const showingUnboundConversation = owner === personal && !state.legacyView && state.surface === 'conversations' &&
        state.selectedSessionId === intent.sessionId && state.focus.moduleId === intent.moduleId && state.focus.workId == null;
      if (showingUnboundConversation) captureCurrentObjectState();
      owner.rebindConversation?.(intent.moduleId, intent.sessionId, null, work.id);
      if (showingUnboundConversation) {
        state.focus.workId = work.id;
        state.dockSelections.set(JSON.stringify([intent.moduleId, work.id]), intent.sessionId);
        state.shouldRestoreFocus = true;
        saveViewState();
      }
    } else {
      if (intent.existingWorkId) {
        intent.workRef = existingUpgradeWork(intent, scope);
        if (!intent.workRef) return false;
      }
      const work = data.workOf(intent.workRef?.object_id);
      const preparation = data.readyPreparation(work);
      if (!work || work.moduleId !== intent.moduleId || !sameRef(preparation?.workRef, intent.workRef) ||
          !refs.some(ref => sameReceiptRef(ref, preparation?.ref, scope.projectId))) return false;
    }
    intent.confirmed.add(action);
    return true;
  }

  function continuityBlock(action) {
    if (unresolvedWrites().has(action) || (UPGRADE_STEPS.includes(action) &&
        [...(upgradeJournal()?.intents.values() ?? [])].some(intent => intent.keys.has(action) && !intent.confirmed.has(action)))) {
      return uncertainWrite;
    }
    return null;
  }

  function writeError(error, message, code = error?.code) {
    return Object.assign(new Error(message, { cause: error }), { status: error?.status, code });
  }

  function writeScopeCurrent(scope) {
    const latest = data.scope();
    return latest?.projectId === scope.projectId && latest?.storeId === scope.storeId &&
      ctx.isWriteScopeCurrent?.() !== false;
  }

  async function acknowledgeWrite({ projectId, storeId }, key) {
    if (!ctx.recoverOperations || data.isPreview()) return;
    try { await ctx.run({ action: 'operation-acknowledge', key, projectId, storeId, input: {} }); }
    catch { /* the terminal receipt can still be read from the original operation */ }
  }

  async function cancelUnsubmittedOperation(scope, key) {
    if (!writeScopeCurrent(scope)) return false;
    const { projectId, storeId } = scope;
    try {
      const result = await ctx.run({ action:'operation-cancel', key, projectId, storeId, input:{} });
      return result?.cancelled === true;
    } catch { return false; }
  }

  async function reconcileWrites(scope) {
    const latest = data.scope();
    if (!scope || !ctx.recoverOperations || !ctx.run || latest?.projectId !== scope.projectId || latest?.storeId !== scope.storeId) return;
    const operations = unresolvedWrites();
    const receipts = new Map();
    await Promise.all([...operations].map(async ([action, key]) => {
      if (action === 'continue-work') return;
      try {
        const { projectId, storeId } = scope;
        const receipt = await ctx.run({ action: 'operation-status', key, projectId, storeId, input: {} });
        if (!['committed', 'rejected'].includes(receipt?.status) || operations.get(action) !== key ||
            (receipt.command && receipt.command !== 'workbench.' + action)) return;
        operations.delete(action);
        receipts.set(action, receipt);
        if (writeScopeCurrent(scope)) await acknowledgeWrite(scope, key);
      } catch { /* keep the lock while the original result is unknown */ }
    }));
    if (writeScopeCurrent(scope)) {
      const journal = upgradeJournal();
      if (journal) await reconcileUpgrades(journal);
    }
    return receipts;
  }

  async function reconcileUpgrades(journal) {
    const { scope, intents } = journal;
    const { projectId, storeId } = scope;
    const read = (action, key) => ctx.run({ action, key, projectId, storeId, input: {} });
    for (const intent of intents.values()) {
      if (intent.busy || !writeScopeCurrent(scope)) continue;
      intent.busy = true;
      const focus = state.focus;
      try {
        for (const step of upgradeSteps(intent)) {
          const key = intent.keys.get(step);
          if (!key) break;
          if (intent.confirmed.has(step)) continue;
          let receipt;
          try {
            receipt = await read('operation-status', key);
          } catch (error) {
            if (error?.code !== 'OPERATION_OUTCOME_UNKNOWN' || !writeScopeCurrent(scope)) break;
            const inventory = await ctx.run({ action:'operation-list', projectId, storeId, input:{} });
            if (!writeScopeCurrent(scope) || !list(inventory?.operations).some(row =>
              row.ref === key && row.action === step && row.submitted === false)) break;
            if (!await cancelUnsubmittedOperation(scope, key)) break;
            intent.keys.delete(step);
            saveUpgrade(journal, intent);
            break;
          }
          if (!writeScopeCurrent(scope) || receipt?.command !== 'workbench.' + step) break;
          if (receipt.status === 'rejected') {
            intent.keys.delete(step);
            saveUpgrade(journal, intent);
            await acknowledgeWrite(scope, key);
            break;
          }
          if (receipt.status !== 'committed' || !confirmUpgradeStep(journal, intent, step, receipt)) break;
          await acknowledgeWrite(scope, key);
        }
        if (intent.confirmed.has(PREPARE_STEP)) finishUpgrade(journal, intent, focus);
      } catch { /* keep the original operation while its outcome cannot be confirmed */ }
      finally { intent.busy = false; }
    }
  }

  async function commitContinuity(action, input, { onSuccess, successToast = '项目记录已更新。', upgrade } = {}) {
    const scope = data.scope();
    if (!scope || typeof ctx.run !== 'function') {
      throw new Error('当前连接没有提供受信写入入口。');
    }
    if (!writeScopeCurrent(scope)) throw writeError({ status: 403 }, returnToSession, 'HOST_SESSION_CHANGED');
    if (data.readState().stale) throw writeError({ status: 409 }, '数据已过期，请先刷新后继续。', 'SNAPSHOT_STALE');
    const operations = unresolvedWrites();
    if (continuityBlock(action)) throw writeError(null, uncertainWrite, 'OPERATION_OUTCOME_UNKNOWN');
    if (upgrade && !upgrade.current()) throw writeError({ status: 403 }, returnToSession, 'HOST_SESSION_CHANGED');
    if (state.pendingWrite) {
      throw new Error('上一个写入操作仍在核对中，请稍候。');
    }
    state.pendingWrite = action;
    try {
      const { projectId, storeId } = scope;
      let key;
      if (ctx.recoverOperations && !data.isPreview()) {
        const reg = await ctx.run({
          action: 'operation-register',
          projectId,
          storeId,
          input: { action, input },
        });
        if (!reg?.operation?.ref) throw new Error('原操作登记未获确认，请刷新后核对。');
        key = reg.operation.ref;
      } else {
        key = globalThis.crypto?.randomUUID?.() ?? `ide-${action}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      }
      if (upgrade) {
        upgrade.intent.keys.set(action, key);
        if (ctx.recoverOperations && !data.isPreview() &&
            (!ORIGINAL_OPERATION_REF.test(key) || !saveUpgrade(upgrade.journal, upgrade.intent))) {
          if (await cancelUnsubmittedOperation(scope, key)) {
            upgrade.intent.keys.delete(action);
            saveUpgrade(upgrade.journal, upgrade.intent);
          }
          throw writeError(null, upgradeStorageUnavailable, 'OPERATION_RECOVERY_UNAVAILABLE');
        }
      }
      if (!writeScopeCurrent(scope) || upgrade && !upgrade.current()) {
        throw writeError({ status: 403 }, returnToSession, 'HOST_SESSION_CHANGED');
      }
      let receipt;
      try {
        receipt = await ctx.run({ action, key, projectId, storeId, input });
      } catch (error) {
        const status = error?.status;
        const knownCode = isWriteDenied(error) || ['CAS_CONFLICT', 'STALE_REVISION'].includes(error?.code);
        if (!knownCode && (!status || status === 408 || status >= 500 || status < 400 || error?.code === 'OPERATION_OUTCOME_UNKNOWN')) {
          if (!upgrade) {
            operations.set(action, key);
            if (action === 'continue-work') continuationOwners.set(key, input.workRef.object_id);
          }
          throw writeError(error, uncertainWrite, 'OPERATION_OUTCOME_UNKNOWN');
        }
        throw error;
      }
      if (!writeScopeCurrent(scope)) throw writeError({ status: 403 }, returnToSession, 'HOST_SESSION_CHANGED');
      if (upgrade) {
        if (!upgrade.current()) return receipt;
        data.invalidate();
        await ctx.refresh?.();
        if (!writeScopeCurrent(scope) || receipt?.status !== 'committed' ||
            !confirmUpgradeStep(upgrade.journal, upgrade.intent, action, receipt)) {
          throw writeError(null, uncertainWrite, 'OPERATION_OUTCOME_UNKNOWN');
        }
      }
      if (action === 'continue-work' && ctx.recoverOperations && !data.isPreview()) {
        operations.set(action, key);
        continuationOwners.set(key, input.workRef.object_id);
      } else await acknowledgeWrite(scope, key);
      if (!writeScopeCurrent(scope) || upgrade && !upgrade.current()) return receipt;
      if (successToast) ctx.toast?.(data.isPreview() ? `${successToast}（示例预览模拟，不写入真实 Store）` : successToast);
      if (!upgrade) {
        data.invalidate();
        await ctx.refresh?.();
      }
      if (!writeScopeCurrent(scope)) return receipt;
      if (onSuccess) await onSuccess(receipt);
      else ctx.render?.();
      return receipt;
    } catch (error) {
      if (isWriteDenied(error)) throw writeError(error, returnToSession);
      if (error?.code === 'CAS_CONFLICT' || error?.code === 'STALE_REVISION') {
        throw writeError(error, '数据已被更新，请先核对最新内容。刷新后可继续，已填写的内容会保留。');
      }
      throw error;
    } finally {
      state.pendingWrite = null;
    }
  }

  // ---------------------------------------------------------------------
  // Dialogs: exact record reading, handoff package, new work, dual-track upgrade, find
  // ---------------------------------------------------------------------

  function readRecordDirect(ref, onDone) {
    const scope = data.scope();
    if (!scope || !exactRef(ref, scope.projectId) || !/^[a-f0-9]{64}$/.test(ref.digest) || typeof ctx.readRecord !== 'function') {
      onDone(null, '当前连接没有提供该项目的精确正文读取。'); return;
    }
    const current = captureReadScope();
    Promise.resolve().then(() => ctx.readRecord(ref, scope.asOf)).then(result => {
      if (!current()) return;
      if (result?.schema !== 'project-continuity-record/1' || result.projectId !== scope.projectId ||
          result.storeId !== scope.storeId || result.asOf !== scope.asOf || !sameRef(result.ref, ref)) {
        onDone(null, '无法核对正文所属项目、数据快照或版本摘要。'); return;
      }
      onDone(result, null);
    }).catch(error => { if (current()) onDone(null, error?.message ?? '正文暂不可读。'); });
  }

  function textOfRecord(result) {
    const record = result?.record ?? {};
    const payload = record.record ?? record.payload ?? record;
    if (typeof payload?.source_text === 'string' && payload.source_text) return payload.source_text;
    if (typeof payload?.text === 'string' && payload.text) return payload.text;
    if (typeof payload?.body === 'string' && payload.body) return payload.body;
    if (result?.ref?.object_type === 'business_requirement' && typeof payload?.goal === 'string') {
      const fields = new Map();
      for (const row of requirementClauses({ goal: '' }, { ...payload, source_text: undefined })) {
        if (!row.right) continue;
        if (!fields.has(row.label)) fields.set(row.label, []);
        fields.get(row.label).push(row.right);
      }
      if (fields.size) return [...fields].map(([label, lines]) => [label, ...lines].join('\n')).join('\n\n');
    }
    if (typeof payload?.goal === 'string' && payload.goal) {
      const lines = [payload.title, payload.goal, typeof payload.scope === 'string' ? payload.scope : ''];
      for (const item of list(payload.acceptance_items ?? payload.acceptanceItems ?? payload.criteria)) {
        lines.push(typeof item === 'string' ? item : item?.criterion ?? item?.text ?? '');
      }
      return lines.filter(Boolean).join('\n');
    }
    if (payload && typeof payload === 'object') return JSON.stringify(payload, null, 2).slice(0, 16000);
    return '正文没有可读文本。';
  }

  function moduleEvidenceKey() {
    const scope = data.scope();
    const page = state.maintenanceDocument;
    return JSON.stringify([scope?.projectId, scope?.storeId, scope?.asOf, state.surface, state.focus.level, state.focus.id,
      state.execModuleFilter, state.execWorkId, page?.kind, page?.id, page?.catalogDigest, page?.version]);
  }

  function currentModuleEvidence() {
    return evidenceScene?.key === moduleEvidenceKey() && ctx.isReadScopeCurrent?.() !== false ? evidenceScene : null;
  }

  function readModuleRecords(request) {
    const scope = data.scope();
    if (typeof ctx.readModuleRecords !== 'function' || !scope || !request.nodeId || ctx.isReadScopeCurrent?.() === false) return null;
    const key = JSON.stringify([scope.projectId, scope.storeId, scope.asOf, request]);
    if (moduleRecordCache.has(key)) return moduleRecordCache.get(key);
    if (moduleRecordCache.size >= 64) moduleRecordCache.delete(moduleRecordCache.keys().next().value);
    const scene = moduleEvidenceKey();
    const loading = {loading:true};
    moduleRecordCache.set(key, loading);
    loading.settled = Promise.resolve().then(async () => {
      if (moduleRecordCache.get(key) !== loading) return;
      if (ctx.isReadScopeCurrent?.() === false) { moduleRecordCache.delete(key); return; }
      let value;
      try {
        const result = await ctx.readModuleRecords(request);
        if (!result || result.projectId && result.projectId !== scope.projectId || result.storeId && result.storeId !== scope.storeId ||
            result.nodeId && result.nodeId !== request.nodeId ||
            result.moduleNamespace && result.moduleNamespace !== request.moduleNamespace) throw new Error('模块记录归属已变化。');
        value = result;
      } catch { value = {failed:true}; }
      if (moduleRecordCache.get(key) !== loading) return;
      moduleRecordCache.set(key, value);
      if (ctx.isReadScopeCurrent?.() !== false && (scene === moduleEvidenceKey() ||
          (currentModuleEvidence()?.request.nodeId === request.nodeId &&
            currentModuleEvidence()?.request.moduleNamespace === request.moduleNamespace))) ctx.render?.();
      return value;
    });
    return loading;
  }

  async function openModuleRecord(key, handoffId) {
    const evidence = currentModuleEvidence();
    const action = handoffId ? 'module-ide:ide:cross-handoff-document:' + enc(JSON.stringify([handoffId, key])) :
      'module-ide:ide:module-record-open:' + enc(key);
    const row = evidence && (handoffId
      ? evidence.entries.find(entry => entry.id === handoffId && entry.docRefs.includes(key)) && {title:key, path:key}
      : Object.values(evidence.recordModel.groups).flat().find(item => item.action === action));
    if (!row) return;
    const reader = {scene:evidence.key, action, title:row.title, path:row.path, loading:true};
    moduleReader = reader;
    ctx.render?.();
    ctx.focus?.('[data-module-record-reader]', 'nearest');
    const loaded = (body, failed) => {
      if (moduleReader !== reader || !currentModuleEvidence() || moduleEvidenceKey() !== reader.scene) return;
      Object.assign(reader, {loading:false, body, failed});
      ctx.render?.();
    };
    if (row.ref) {
      readRecordDirect(row.ref, (result, problem) => loaded(result ? textOfRecord(result) : '', Boolean(problem)));
    } else {
      try {
        const body = await ctx.readProjectMarkdown?.(row.path);
        loaded(body, typeof body !== 'string');
      } catch { loaded('', true); }
    }
  }

  function canOpenCrossPlatformConversation() {
    const scope = data.scope();
    return Boolean(scope && writeScopeCurrent(scope) && !data.readState().stale && !data.readState().forbidden &&
      (ctx.host?.openCrossPlatformConversation || canDiscussProject() && ctx.host?.createIndependentConversation));
  }

  function canSaveCrossPlatformHandoff(sessionId) {
    const scope = data.scope();
    return Boolean(sessionId && crossPlatformHostKey(ctx.conversationHost) && scope &&
      typeof ctx.saveCrossPlatformConversation === 'function' && writeScopeCurrent(scope) &&
      !data.readState().stale && !data.readState().forbidden && ctx.projectImportLive?.() !== false);
  }

  function crossPlatformSessionOrigin(sessionId, origin) {
    const scope = data.scope();
    if (!scope || !sessionId || !ctx.conversationHost) return null;
    const key = 'xiaobai:handoff-origin:' + JSON.stringify([crossPlatformHostKey(ctx.conversationHost), scope.projectId, scope.storeId, sessionId]);
    if (origin) {
      if (crossPlatformOrigins.size >= 64) crossPlatformOrigins.delete(crossPlatformOrigins.keys().next().value);
      crossPlatformOrigins.set(key, origin);
      try { browserWindow?.sessionStorage?.setItem(key, JSON.stringify(origin)); } catch { /* Keep the in-memory pointer. */ }
      return origin;
    }
    if (crossPlatformOrigins.has(key)) return crossPlatformOrigins.get(key);
    try { return JSON.parse(browserWindow?.sessionStorage?.getItem(key) ?? 'null'); }
    catch { return null; }
  }

  async function startCrossPlatformHandoff(id, copyOnly) {
    const evidence = currentModuleEvidence();
    const entry = evidence?.entries.find(item => item.id === id);
    if (!entry || openingCrossPlatform) return;
    const {request, currentVersion} = evidence;
    const prompt = buildCrossPlatformContinuationPrompt(entry, {id:request.nodeId, name:request.moduleName}, currentVersion);
    if (copyOnly || !canOpenCrossPlatformConversation()) {
      await copyText(prompt, '接续提示');
      return;
    }
    const scope = data.scope();
    const host = ctx.host?.openCrossPlatformConversation;
    const origin = {request, continuedFrom:entry.id, basisVersion:typeof parseCrossPlatformVersion(entry.basisVersion) === 'number'
      ? currentVersion.project : currentVersion.document};
    openingCrossPlatform = true;
    try {
      let sessionId;
      if (host) {
        // A host adapter opens a new conversation with an editable draft and returns its session ID.
        sessionId = await host({prompt, moduleId:request.nodeId, continuedFrom:entry.id});
      } else {
        const opened = await discussProject(prompt, {allowEmptyIntake:true, createIndependent:true, seedLabel:'跨平台接续提示'});
        if (opened) sessionId = state.selectedSessionId;
      }
      if (!writeScopeCurrent(scope)) return;
      if (typeof sessionId !== 'string' || !sessionId || sessionId === ctx.currentConversationId) {
        ctx.toast?.('新对话暂未确认，可复制接续提示后手动打开。');
        return;
      }
      crossPlatformSessionOrigin(sessionId, origin);
      ctx.render?.();
    } catch {
      if (writeScopeCurrent(scope)) ctx.toast?.('新对话暂未确认，可复制接续提示后手动打开。');
    } finally {
      openingCrossPlatform = false;
    }
  }

  async function showCrossPlatformHandoffEditor(fromModule) {
    const evidence = fromModule ? currentModuleEvidence() : null;
    if (fromModule && !evidence) return;
    const scene = scopeParts();
    const sessionId = fromModule ? ctx.currentConversationId : state.dockSessionId ?? state.selectedSessionId;
    if (!canSaveCrossPlatformHandoff(sessionId)) return;
    const origin = crossPlatformSessionOrigin(sessionId);
    const request = evidence?.request ?? (scene.module ? moduleRecordsRequest(scene.module, data) : origin?.request);
    if (!request?.nodeId) return;
    const scope = data.scope();
    const staysHere = captureReadScope();
    const currentScope = () => staysHere() && writeScopeCurrent(scope) && canSaveCrossPlatformHandoff(sessionId);
    const recordIndex = readModuleRecords(request);
    const records = recordIndex?.settled ? await recordIndex.settled : recordIndex;
    if (!currentScope()) return;
    const entries = crossPlatformHandoffs(records?.crossPlatformConversations, request);
    const work = !fromModule ? scene.work : null;
    const identity = {sourceHost:ctx.conversationHost, sourceSessionId:sessionId, moduleId:request.nodeId,
      moduleNamespace:request.moduleNamespace};
    const key = crossPlatformConversationKey(identity);
    const prior = entries.find(entry => crossPlatformConversationKey(entry) === key);
    const session = data.availableNativeSessions().find(row => row.sessionId === sessionId);
    const title = prior?.title || personal.label(sessionId) || session?.displayTitle || '当前对话';
    const scopedBasis = work ? parseCrossPlatformVersion(businessVersion(data.workVersion(work).fixed)) : null;
    const current = evidence?.currentVersion;
    const basisVersion = prior?.basisVersion ?? scopedBasis ?? parseCrossPlatformVersion(origin?.basisVersion) ??
      parseCrossPlatformVersion(current?.document) ?? parseCrossPlatformVersion(current?.project ?? businessVersion(data.requirement()?.ref));
    const continuedFrom = prior?.continuedFrom ?? (origin?.request?.nodeId === request.nodeId &&
      origin.request.moduleNamespace === request.moduleNamespace ? origin.continuedFrom : null);
    const choices = entries.filter(entry => entry.id !== prior?.id);
    const body = handoffEditor({title, basisVersion, continuedFrom, summary:prior?.summary,
      docRefs:prior?.docRefs ?? (request.docPath ? [request.docPath] : []), outputs:prior?.outputs, pendingItems:prior?.pendingItems}, choices);
    ctx.dialog?.('记录为跨平台交接', body, async panel => {
      const status = panel.querySelector('[data-ide-error]');
      if (!currentScope()) { status.textContent = '项目或对话已变化，请重新打开交接表单。'; return false; }
      const value = name => panel.querySelector('[name="' + name + '"]')?.value.trim() ?? '';
      const lines = name => value(name).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
      const input = {...identity, ...(prior && {expectedRevision:prior.revision ?? 1}),
        workId:work?.id ?? prior?.workId ?? null, title:value('title'),
        basisVersion:parseCrossPlatformVersion(value('basisVersion')), summary:value('summary'),
        outputs:lines('outputs'), docRefs:lines('docRefs'), pendingItems:lines('pendingItems'),
        continuedFrom:panel.querySelector('[name="continuedFrom"]') ? value('continuedFrom') || null : continuedFrom || null};
      if (!validCrossPlatformConversation(input, {saved:false})) {
        status.textContent = '请填写名称和依据版本。摘要限 100 字，各清单最多 8 项，文件须使用项目相对路径。';
        return false;
      }
      try {
        if (typeof ctx.nativeConversation?.verify === 'function' && !await verifyNative(sessionId)) {
          status.textContent = '当前项目暂时无法核对这段原生对话。';
          return false;
        }
        if (!currentScope()) return false;
        const result = await ctx.saveCrossPlatformConversation(input);
        if (result?.projectId !== scope.projectId || result.storeId !== scope.storeId ||
            !validCrossPlatformConversation(result.entry) || crossPlatformConversationKey(result.entry) !== key) {
          throw new Error('暂未确认交接记录保存，请刷新当前模块核对。');
        }
        moduleRecordCache.clear();
        if (!currentScope()) return false;
        ctx.closeDialog?.(panel);
        ctx.render?.();
        ctx.toast?.('跨平台交接已保存。');
      } catch (error) {
        if (currentScope()) {
          if (error?.code === handoffConflictCode) moduleRecordCache.clear();
          status.textContent = error?.code === handoffConflictCode ? handoffConflictReason :
            error?.message || '交接保存结果待核对，请刷新当前模块后重试。';
        }
        return false;
      }
    });
  }

  function moduleContext(evidence) {
    const {request, responsibility, recordModel:{groups}} = evidence;
    const paths = [...new Set([request.docPath, ...groups.specs.map(row => row.path)].filter(Boolean))];
    const records = groups.records.slice(0, 4).map(row =>
      '- ' + [row.title, row.updatedAt, row.summary, row.path].filter(Boolean).join(' · '));
    return [
      `模块：${request.moduleName || request.nodeId}（${request.nodeId}）`,
      responsibility ? '模块职责：' + responsibility : '模块职责：暂无已读说明',
      paths.length ? '规范与设计原件\n' + paths.map(path => '- ' + path).join('\n') : '规范与设计原件：暂无已读路径',
      records.length ? '最近执行与决策记录\n' + records.join('\n') : '最近执行与决策记录：暂无已读记录',
    ].join('\n\n');
  }

  async function useModuleNativeSession(sessionId, command, target) {
    const evidence = currentModuleEvidence();
    if (!evidence) return;
    const row = recentModuleHostSessions(ui(), evidence.sessions).find(item => item.sessionId === sessionId);
    if (!row) return;
    const stillHere = () => currentModuleEvidence()?.key === evidence.key;
    const binding = command !== 'module-native-open';
    if (nativeEnabled() && (!await verifyNative(sessionId, binding) || !stillHere())) {
      ctx.toast?.('当前项目暂时无法核对这段原生对话。');
      return;
    }
    if (!binding) {
      if (ctx.host?.openSession) await ctx.host.openSession(sessionId);
      else if (nativeEnabled()) focusConversation(sessionId, {allowNative:true});
      return;
    }
    if (!nativeEnabled() || !evidence.moduleId || !stillHere()) return;
    if (command === 'module-native-link') {
      await attachModuleSession(ui(), evidence.moduleId, row, stillHere);
      if (stillHere()) { ctx.toast?.('原生对话已关联到本模块。'); ctx.render?.(); }
      return;
    }
    const workId = target?.closest?.('li')?.querySelector('[data-module-native-work]')?.value;
    const work = data.workOf(workId);
    if (!work || work.moduleId !== evidence.moduleId || work.disposition !== 'open') {
      ctx.toast?.('请选择本模块中进行的工作。');
      return;
    }
    if (!capability('bind-work-conversation')) return;
    await commitContinuity('bind-work-conversation', {workRef:work.ref, sessionId}, {successToast:'原生对话已关联到所选工作。'});
  }

  function openRequirementEditor() {
    const scope = data.scope();
    const saved = data.requirement();
    const current = captureReadScope();
    const writable = () => Boolean(scope && writeScopeCurrent(scope) && homeActionWritable(ui(), 'publish-basis') &&
      typeof ctx.run === 'function' && (!saved || exactRef(saved.ref, scope.projectId, 'business_requirement')));
    const modules = data.moduleIndex().rows.filter(module => !module.archived && module.responsibility &&
      exactRef(module.semanticRef ?? module.ref, scope?.projectId, 'business_module') &&
      exactRef(module.presentationRef, scope?.projectId));
    const titleFor = businessMapTitles(data.moduleIndex(), modules);
    const rows = requirementRows(saved, modules);
    const criteria = rows.filter(row => row.kind === 'requirement');
    const previousOwners = new Set(criteria.flatMap(row => row.moduleIds));
    const joinRows = kind => rows.filter(row => row.kind === kind).map(row => row.text).join('\n');
    const criterion = (row, index) => `<fieldset data-requirement-criterion>
      <legend>验收标准 ${index + 1}</legend>
      <textarea name="criterion" rows="2" maxlength="500" aria-label="验收标准 ${index + 1}">${escape(row?.text ?? '')}</textarea>
      ${modules.length ? `<details><summary>责任模块</summary><div class="desk-requirement-owners">
        ${modules.map(module => `<label><input type="checkbox" name="owner" value="${escape(module.id)}"${row?.moduleIds.includes(module.id) ? ' checked' : ''}>${escape(titleFor(module))}</label>`).join('')}
      </div></details>` : '<small>暂无可选择的已登记业务模块。</small>'}
    </fieldset>`;
    const canWrite = writable() && criteria.length <= 12;
    const available = modules.length ? '' : '<p class="desk-module-empty">添加或导入可办工作模块后，可为条款分配责任。</p>';
    let submitting = false;
    const count = Math.max(1, criteria.length);
    const panel = ctx.dialog?.(saved ? '修订项目需求' : '发布项目需求', `<div class="studio-form desk-requirement-editor" data-requirement-editor>
      ${!canWrite ? `<p role="status">${criteria.length > 12 ? '当前需求超过一次发布支持的 12 条验收标准。' :
        '当前连接为只读。请切换到有写入权限的连接后发布新版。'}</p>` : ''}
      <label>需求标题<input name="title" maxlength="160" value="${escape(saved?.title ?? '')}"></label>
      <label>项目目标<textarea name="goal" rows="3" maxlength="2000">${escape(joinRows('goal'))}</textarea></label>
      <label>范围边界<textarea name="scope" rows="2" maxlength="4000">${escape(joinRows('scope'))}</textarea></label>
      <div data-requirement-criteria>${Array.from({length:count}, (_, index) => criterion(criteria[index], index)).join('')}</div>
      <button class="btn" type="button" data-requirement-add${count >= 12 ? ' hidden' : ''}>添加验收标准</button>
      ${available}
      <label>不包含内容（每行一条）<textarea name="nonGoals" rows="3">${escape(joinRows('non-goal'))}</textarea></label>
      <p data-error role="alert"></p>
      <div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply${canWrite ? '' : ' disabled'}>发布新版需求</button></div>
    </div>`, async form => {
      if (submitting) return false;
      const error = form.querySelector('[data-error]');
      const head = data.requirement()?.ref ?? null;
      if (!current() || !canWrite || !writable() || (head || saved?.ref) && !sameRef(head, saved?.ref)) {
        error.textContent = '项目或现行版本已变化。请核对当前版本后再发布。';
        return false;
      }
      const text = name => form.querySelector(`[name="${name}"]`).value.trim();
      const input = {expectedRef:saved?.ref ?? null, title:text('title'), goal:text('goal'), scope:text('scope'),
        criteria:[], nonGoals:text('nonGoals').split(/\r?\n/).map(line => line.trim()).filter(Boolean)};
      const owners = new Map();
      for (const field of form.querySelectorAll('[data-requirement-criterion]')) {
        const value = field.querySelector('[name="criterion"]').value.trim();
        if (!value) continue;
        input.criteria.push(value);
        for (const check of field.querySelectorAll('[name="owner"]:checked')) {
          if (!modules.some(module => module.id === check.value)) continue;
          if (!owners.has(check.value)) owners.set(check.value, []);
          owners.get(check.value).push('requirement-' + input.criteria.length);
        }
      }
      for (const module of modules) {
        if (previousOwners.has(module.id) && !owners.has(module.id)) owners.set(module.id, []);
      }
      if (!input.title || !input.goal || input.criteria.length > 12 || input.nonGoals.length > 12 ||
          [...input.criteria, ...input.nonGoals].some(line => [...line].length > 500) || owners.size > 16) {
        error.textContent = '标题与目标为必填。验收标准和不包含内容各限 12 条，每条至多 500 字，一次发布最多关联 16 个责任模块。';
        return false;
      }
      if (owners.size) input.modules = modules.filter(module => owners.has(module.id)).map(module => ({
        id:module.id, name:module.name || module.title, responsibility:module.responsibility,
        expectedRef:module.semanticRef ?? module.ref, expectedPresentationRef:module.presentationRef,
        criterionIds:owners.get(module.id),
      }));
      submitting = true;
      try {
        return Boolean(await commitContinuity('publish-basis', input, {successToast:'项目需求已发布新版。'}));
      } catch (problem) {
        error.textContent = problem.message || '发布结果暂不可读。';
        return false;
      } finally { submitting = false; }
    });
    const add = panel?.querySelector?.('[data-requirement-add]');
    add?.addEventListener('click', () => {
      const list = panel.querySelector('[data-requirement-criteria]');
      const index = list.children.length;
      if (index >= 12) return;
      list.insertAdjacentHTML('beforeend', criterion(null, index));
      add.hidden = index === 11;
      list.lastElementChild.querySelector('textarea').focus();
    });
  }

  function showRecordDialog(ref) {
    const request = {};
    state.recordDialogRequest = request;
    const owner = currentObjectKey();
    const exact = ref ? `${ref.object_type} · ${ref.object_id}@${ref.revision_id}` : '';
    ctx.dialog?.('查阅依据原文', `<div class="ide-dialog" role="status">${loadingState('正在读取精确正文…')}</div>`);
    readRecordDirect(ref, (result, problem) => {
      if (state.recordDialogRequest !== request || currentObjectKey() !== owner) return;
      ctx.closeDialog?.();
      if (problem) {
        ctx.dialog?.('查阅依据原文', `<div class="ide-dialog">
          ${unavailableState('正文暂不可读', { reason: problem })}
          <p class="ide-caption">${escape(exact)}</p>
        </div>`);
        return;
      }
      const text = textOfRecord(result);
      ctx.dialog?.('查阅依据原文', `<div class="ide-dialog">
        <dl class="ide-kv"><div><dt>类型</dt><dd>${escape(ref.object_type)}</dd></div>
          <div><dt>版本</dt><dd>${escape(versionTag(ref))}</dd></div>
          <div><dt>来源</dt><dd>${result.source ? escape(String(result.source.commitSeq ?? '')) : '精确保留'}</dd></div></dl>
        <pre class="ide-record-text" tabindex="0">${escape(text)}</pre>
        <p class="ide-caption">读取的是请求的精确版本；不随项目现行版自动替换。</p>
      </div>`);
    });
  }

  function handoffPayload(work, selected = state.handoffItems) {
    const view = work ? data.workView(work) : null;
    if (!view) return '';
    const lines = [
      `项目：${identity()}`,
      `模块：${view.modulePath}`,
      `工作：${work.title || '未命名工作'}`,
    ];
    if (selected.has('goal')) {
      const local = ensurePersonal();
      const note = local.note(work.id);
      const sampleKey = state.focus.level === 'conversation' && state.focus.workId === work.id
        ? currentObjectKey() : 'work:' + work.id;
      const sample = local.objectState(sampleKey).selectedSample;
      if (view.goal) lines.push(`目标：${view.goal}`);
      if (note) lines.push(`工作便笺草稿：${note}`);
      if (sample) lines.push(`当前核验样本：${sample}`);
    }
    if (selected.has('basis')) {
      lines.push(view.version.fixed ? `${view.version.fixedLabel}：${view.version.fixedTag}` : view.version.fixedLabel,
        `项目现行：${view.version.currentTag}`);
      for (const [key, label] of [['projectRequirementRef', '固定项目需求'], ['projectArchitectureRef', '固定项目架构'], ['moduleRequirementRef', '固定模块需求'], ['moduleArchitectureRef', '固定模块架构']]) {
        if (key === 'projectRequirementRef' && !view.version.usedInput) continue;
        const ref = work.documentRefs?.[key];
        if (ref) lines.push(`${label}：${ref.object_id}@${ref.revision_id}（SHA-256 ${String(ref.digest).slice(0, 12)}…）`);
      }
    }
    if (selected.has('sources')) {
      for (const source of view.sources) {
        const session = data.sessionOf(source.sessionId);
        const locator = source.ref ? ` · 登记 ${source.ref.object_id}@${source.ref.revision_id}` : '';
        lines.push(`已登记来源：${sessionLabel(session)} · 会话 ${source.sessionId ?? '待核对'} · 回合 #${source.startSeq ?? '?'}–${source.endSeq ?? '?'}${locator}`);
      }
    }
    if (selected.has('open') && work.disposition === 'open') {
      lines.push(`下一步/等待：${view.waiting.owner} · ${view.waiting.label}`);
      const reason = work.waitingOn?.reason || view.waiting.reason;
      if (reason) lines.push(`未决原因：${reason}`);
      for (const item of list(work.deliveryItems)) {
        if (item.stateReason && ['待认领', '已接手', '待交付', '受阻'].includes(item.state)) {
          lines.push(`未决交付：${item.title} · ${item.stateReason}`);
        }
      }
    }
    lines.push('对方是否已读：暂不可知（请到原对话窗口确认）。');
    return lines.join('\n');
  }

  async function copyText(text, label = '交接内容') {
    try {
      await navigator.clipboard.writeText(text);
      ctx.toast?.(`${label}已复制。`);
      return true;
    } catch {
      ctx.toast?.('剪贴板暂不可用，可以在弹窗中手动复制。');
      ctx.dialog?.(`复制${label}`, `<div class="ide-dialog"><p>选择下方内容并复制。</p><textarea class="ide-copy-area" readonly rows="10">${escape(text)}</textarea></div>`);
      return false;
    }
  }

  function showHandoffDialog(workId) {
    const work = data.workOf(workId);
    if (!work) { ctx.toast?.('这项工作暂不可读。'); return; }
    const payload = handoffPayload(work);
    const sessions = data.sessionIndex().filter(session => session.works.some(item => item.id === work.id) || session.latest);
    const targets = sessions.slice(0, 8);
    function updatePreview(controls) {
      const selected = new Set([...controls.querySelectorAll('[data-ide-handoff]:checked')].map(input => input.dataset.ideHandoff));
      const text = handoffPayload(work, selected);
      if (preview) preview.textContent = text;
      return { selected, text };
    }
    const panel = ctx.dialog?.('工作交接', `<div class="ide-dialog ide-handoff-dialog">
      <div class="ide-dialog-section">
        <h3>交接内容</h3>
        ${HANDOFF_OPTIONS.map(([key, label]) => `<label class="ide-check"><input type="checkbox" data-ide-handoff="${key}"${state.handoffItems.has(key) ? ' checked' : ''}><span>${label}</span></label>`).join('')}
      </div>
      <div class="ide-dialog-section">
        <h3>收件方</h3>
        <label class="ide-field"><span class="ide-field-label">目标对话</span>
          <select data-ide-handoff-target>${targets.map(session => `<option value="${escape(session.sessionId)}">${escape(personal.label(session.sessionId) || session.title || sessionLabel(session))} · ${escape(session.module?.name ?? '模块待核对')}</option>`).join('') || '<option value="">当前没有可读的绑定对话</option>'}</select>
        </label>
      </div>
      <div class="ide-dialog-section">
        <h3>将要交出的内容</h3>
        <pre class="ide-handoff-preview" data-ide-handoff-preview tabindex="0">${escape(payload)}</pre>
      </div>
      <p class="ide-caption">本机只生成可核对的交接内容并复制/打开目标原生会话；请到原对话窗口确认对方是否已读。</p>
    </div>`, async controls => {
      const { selected, text } = updatePreview(controls);
      state.handoffItems = selected;
      const target = controls.querySelector('[data-ide-handoff-target]')?.value ?? '';
      if (await copyText(text) && target && panel?.isConnected !== false) await ctx.host?.openSession?.(target);
      return false;
    });
    const preview = panel?.querySelector?.('[data-ide-handoff-preview]');
    panel?.addEventListener?.('change', event => {
      if (event.target.matches?.('[data-ide-handoff]')) updatePreview(panel);
    });
  }

  function showNewWorkDialog(moduleId = '') {
    if (!capability('create-work') || data.readState().status !== 'available' || data.readState().stale) {
      ctx.dialog?.('开始新轻轨工作', `<div class="ide-dialog">${unavailableState('当前连接不能新建工作', { reason: capabilityReason('create-work') })}</div>`);
      return;
    }
    const scope = data.scope();
    const plan = publishedWorkPlan(data.projection());
    const index = data.moduleIndex();
    const modules = index.rows.filter(row => typeof row.id === 'string' && row.id && !row.archived);
    const options = modules.map(row => {
      const path = modulePathText(row, index.byId);
      const label = index.duplicates.has(row.name) ? path + ' · ID ' + row.id : path;
      return `<option value="${escape(row.id)}"${row.id === moduleId ? ' selected' : ''}>${escape(label)}</option>`;
    }).join('');
    const chooseModule = !modules.some(row => row.id === moduleId) && (moduleId || modules.length || index.truncated);
    let selected = '', freeGoal = '', submitting = false;
    const panel = ctx.dialog?.('开始新轻轨工作', `<div class="ide-dialog">
      ${workPlanSelect(plan)}
      <label class="ide-field"><span class="ide-field-label">要推进的目标（自然语言，默认走轻轨协作）</span>
        <textarea name="goal" rows="4" maxlength="2000" placeholder="例如：核对资料出处，保留缺少来源的样本"></textarea>
      </label>
      <label class="ide-field"><span class="ide-field-label">主要归属模块</span>
        <select name="moduleId">${chooseModule ? '<option value="" selected disabled>请选择归属模块</option>' : ''}
          <option value="">未归属</option>${options}</select>
      </label>
      <p data-ide-error role="alert" class="ide-field-error"></p>
      <p class="ide-caption">创建后可在工作详情里新建工作对话。</p>
      <div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>创建工作</button></div>
    </div>`, async controls => {
      if (submitting || controls.isConnected === false) return false;
      const goal = controls.querySelector('[name="goal"]')?.value?.trim() ?? '';
      const moduleSelect = controls.querySelector('[name="moduleId"]');
      const moduleValue = moduleSelect?.value ?? '';
      const errorEl = controls.querySelector('[data-ide-error]');
      const activeModule = moduleValue && data.moduleOf(moduleValue);
      let errorMessage = '';
      if (!scope || !writeScopeCurrent(scope) || !capability('create-work') || data.readState().status !== 'available' || data.readState().stale) errorMessage = '项目读取状态或权限已变化，请刷新后从当前项目重新打开。';
      else if (selected && !sameRef(plan?.ref, data.requirement()?.ref)) errorMessage = '项目安排已更新，请重新打开并核对最新安排。';
      else if (moduleSelect?.selectedOptions?.[0]?.disabled || moduleValue && (!activeModule || activeModule.archived)) errorMessage = '请选择当前可用的归属模块或未归属。';
      else if (!goal) errorMessage = '请先写明这项工作要推进的目标。';
      if (errorMessage) { errorEl.textContent = errorMessage; return false; }
      const input = { goal, moduleId: moduleValue || null, ...(selected ? { expectedBasisRef: plan.ref } : {}) };
      submitting = true;
      try {
        await commitContinuity('create-work', input, {
          successToast: '轻轨工作已创建。',
          onSuccess: receipt => {
            if (controls.isConnected === false) return;
            ctx.closeDialog?.();
            const created = list(receipt?.object_refs).find(ref => ref.object_type === 'project_work');
            if (created?.object_id && data.workOf(created.object_id)) focusWork(created.object_id, 'overview');
            else ctx.render?.();
          },
        });
      } catch (error) {
        errorEl.textContent = error?.message ?? '创建工作没有成功。';
      } finally {
        submitting = false;
      }
      return false;
    });
    panel?.querySelector?.('[name="planItem"]')?.addEventListener('change', event => {
      const value = event.target.value;
      if (value === selected || value && !plan?.items[value]) return;
      const field = panel.querySelector('[name="goal"]');
      if (!selected) freeGoal = field.value;
      selected = value;
      field.value = value ? plan.items[value].label : freeGoal;
    });
  }

  function finishUpgrade(journal, intent, focus) {
    journal.intents.delete(intent.sessionId);
    saveUpgrade(journal, intent);
    if (writeScopeCurrent(journal.scope) && state.focus === focus && !state.legacyView && state.surface === 'conversations' &&
        state.selectedSessionId === intent.sessionId && focus.moduleId === intent.moduleId) {
      focusConversation(intent.sessionId, { moduleId: intent.moduleId, workId: intent.workRef.object_id });
    }
  }

  async function upgradeConversation(sessionId) {
    const scene = scopeParts();
    const journal = upgradeJournal();
    if (!journal || state.legacyView || state.surface !== 'conversations' || state.selectedSessionId !== sessionId || !scene.moduleId) return;
    const { scope, intents } = journal;
    let intent = intents.get(sessionId);
    if (intent && intent.moduleId !== scene.moduleId) return;
    if (intent && scene.work && scene.work.id !== (intent.existingWorkId ?? intent.workRef?.object_id)) {
      ctx.toast?.('请先刷新核对这段对话与工作的绑定。');
      return;
    }
    const focus = state.focus;
    const sameScene = () => journal.owner === personal && state.focus === focus && !state.legacyView &&
      state.surface === 'conversations' && state.selectedSessionId === sessionId;
    const current = () => sameScene() && writeScopeCurrent(scope);
    if (!current()) throw writeError({ status: 403 }, returnToSession, 'HOST_SESSION_CHANGED');
    intent ??= { sessionId, moduleId: scene.moduleId, existingWorkId: scene.work?.id, keys: new Map(), confirmed: new Set(), workRef: null };
    if (intent.busy) return;
    if (intent.existingWorkId) {
      intent.workRef = existingUpgradeWork(intent, scope);
      if (!intent.workRef) { ctx.toast?.('请先刷新核对这段对话与工作的绑定。'); return; }
      if (!intent.keys.size && data.readyPreparation(data.workOf(intent.existingWorkId))) return;
    }
    const pending = upgradeSteps(intent).filter(action => !intent.confirmed.has(action));
    for (const action of pending) {
      if (continuityBlock(action)) throw writeError(null, uncertainWrite, 'OPERATION_OUTCOME_UNKNOWN');
      if (!capability(action)) { ctx.toast?.(capabilityReason(action)); return; }
    }
    intents.set(sessionId, intent);
    const upgrade = { journal, intent, current };
    intent.busy = true;
    try {
      for (const action of pending) {
        if (!current()) return;
        if (!capability(action)) { ctx.toast?.(capabilityReason(action)); return; }
        let input = { workRef: intent.workRef };
        if (action === 'create-work') {
          const selection = dockSession(ui(), scene, deskSessions(ui(), scene));
          const goal = selection?.purpose || selection?.name || selection?.title;
          if (!goal) throw new Error('请先为这段对话补充工作目标。');
          input = { moduleId: scene.moduleId, goal };
        } else if (action === 'bind-work-conversation') {
          input.sessionId = sessionId;
        }
        await commitContinuity(action, input, { upgrade,
          successToast: action === PREPARE_STEP ? '已为本对话准备多方案验证。' : '' });
      }
      if (intent.confirmed.has(PREPARE_STEP)) finishUpgrade(journal, intent, focus);
    } catch (error) {
      if (sameScene()) throw error;
    } finally {
      intent.busy = false;
    }
  }

  async function requestConversationUpgrade(sessionId) {
    if (state.surface !== 'conversations' || state.selectedSessionId !== sessionId) return;
    const scope = data.scope();
    const focus = state.focus;
    try {
      await upgradeConversation(sessionId);
    } catch (error) {
      const current = data.scope();
      if (state.surface !== 'conversations' || state.focus !== focus || state.selectedSessionId !== sessionId ||
          !scope || current?.projectId !== scope.projectId || current.storeId !== scope.storeId) return;
      state.upgradeFeedback = { scene:editorSceneKey(), sessionId, message:error.message,
        refresh:error.code !== 'HOST_SESSION_CHANGED' && !isWriteDenied(error) };
      ctx.render?.();
    }
  }

  async function revealNativeSession(targetId) {
    const id = targetId || ctx.currentConversationId || '';
    try {
      if (ctx.host?.revealConversation) {
        const revealed = await ctx.host.revealConversation(id);
        if (revealed) return true;
      }
      if (id && ctx.currentConversationId && id !== ctx.currentConversationId && ctx.host?.openSession) {
        await ctx.host.openSession(id);
        return true;
      }
      if (ctx.host?.showConversation) {
        const shown = await ctx.host.showConversation(id);
        if (shown !== false) return true;
      }
      if (ctx.showHostConversation) {
        const shown = await ctx.showHostConversation(id);
        if (shown !== false) return true;
      }
      if (id && ctx.host?.openSession) {
        await ctx.host.openSession(id);
        return true;
      }
    } catch {
      ctx.toast?.('暂时无法打开原生对话。');
    }
    return false;
  }

  async function openNativeSessionPickerDialog(workId = '') {
    const scene = scopeParts();
    const work = (workId ? data.workOf(workId) : null) ?? scene.work ?? null;
    const moduleId = work?.moduleId ?? scene.moduleId ?? null;
    const native = nativeEnabled();
    const canBind = Boolean(work && work.disposition === 'open' && capability('bind-work-conversation'));
    const moduleBinding = !work && moduleId && canAttachModuleSession(ui(), data.moduleOf(moduleId));
    const newModule = moduleBinding && hasModuleSessionHost(ui(), data.moduleOf(moduleId));
    const newProject = Boolean(!moduleId && native && ctx.host?.createIndependentConversation && canDiscussProject());
    const originallyIntake = state.focus.projectIntake;
    const boundIds = new Set(native && moduleId ? scopedDockSessions(ui(), { moduleId, work }).map(row => row.sessionId) : []);
    const rows = new Map(data.availableNativeSessions({ moduleId, workId: work?.id ?? null }).map(row => [row.sessionId, row]));
    for (const row of !work && moduleId ? scopedDockSessions(ui(), { moduleId, work }) : []) {
      if (boundIds.has(row.sessionId) && !rows.has(row.sessionId)) {
        rows.set(row.sessionId, { ...row, displayTitle: row.displayTitle ?? row.title ?? '模块对话',
          boundModuleIds: [moduleId], boundWorkIds: row.workId ? [row.workId] : [], isBoundToWork: Boolean(row.workId) });
      }
    }
    const eligible = [...rows.values()].filter(row => !native || boundIds.has(row.sessionId) ||
      !row.boundWorkIds.length && !row.boundModuleIds.length && (work ? canBind : !moduleId || moduleBinding));
    const origin = JSON.stringify([data.scope()?.projectId, data.scope()?.storeId, state.surface, state.focus, state.selectedSessionId]);
    const stillHere = () => origin === JSON.stringify([data.scope()?.projectId, data.scope()?.storeId,
      state.surface, state.focus, state.selectedSessionId]);
    const candidates = native ? (await Promise.all(eligible.map(async row =>
      await verifyNative(row.sessionId, Boolean(moduleId && !boundIds.has(row.sessionId))) ? row : null))).filter(Boolean) : eligible;
    if (!stillHere()) return;
    const direct = candidates.length === 1 && !newProject && !newModule;
    async function openLinked(sessionId) {
      const directory = data.chain({ kind:'module-conversations', moduleId, limit:24 });
      await directory?.pending;
      if (!stillHere() || !await verifyNative(sessionId) || !stillHere()) return false;
      const bound = scopedDockSessions(ui(), { moduleId, work }).some(row => row.sessionId === sessionId);
      if (!bound) throw new Error('关联已确认，模块对话目录仍待重新读取。');
      focusConversation(sessionId, { moduleId, workId: work?.id ?? null });
      return true;
    }
    async function attach(row) {
      if (!stillHere()) return false;
      const { sessionId } = row;
      const alreadyBound = boundIds.has(sessionId) || Boolean(work &&
        (list(work.boundSessions).some(binding => binding?.sessionId === sessionId) || row.isBoundToWork));
      if (native && (!await verifyNative(sessionId, Boolean(moduleId && !alreadyBound)) || !stillHere())) {
        throw new Error('当前项目无法核对这段原生对话。');
      }
      if (moduleBinding && !alreadyBound) {
        if (!await attachModuleSession(ui(), moduleId, row, stillHere)) return false;
        return openLinked(sessionId);
      }
      if (canBind && !alreadyBound) {
        const receipt = await commitContinuity('bind-work-conversation', { workRef: work.ref, sessionId }, {
          successToast: direct ? '已直连当前原生对话。' : '已接入原生对话。',
        });
        if (!receipt) return false;
      }
      if (!stillHere()) return false;
      if (native && !work && !moduleId && !direct) ensurePersonal().get().explicitProjectProposalSession = sessionId;
      if (originallyIntake) return discussProject('', { allowEmptyIntake: true, sessionId });
      focusConversation(sessionId, { moduleId, workId: work?.id ?? null, allowNative: !native || !moduleId });
      if (direct && (alreadyBound || !canBind)) ctx.toast?.('已直连当前原生对话。');
      return true;
    }
    if (direct) {
      try {
        await attach(candidates[0]);
      } catch (error) {
        ctx.toast?.(error?.message ?? '绑定原生对话失败。');
      }
      return;
    }
    const embeddable = nativeMountAvailable
      ? candidates.find(row => !row.isCurrentHost && ctx.nativeConversation?.canMount?.(row.sessionId) === true)
      : null;
    const current = candidates.find(row => row.isCurrentHost) ??
      candidates.find(row => row.sessionId === state.selectedSessionId);
    const preferred = embeddable ?? current ?? (!native ? candidates[0] : null);
    const preferredId = preferred?.sessionId ?? '';
    const optionsMarkup = candidates.map(row => {
      const binding = row.isBoundToWork ? '已绑定本工作' : boundIds.has(row.sessionId) ? '已接入本模块' : '未绑定';
      const canEmbedRow = nativeMountAvailable && !row.isCurrentHost && ctx.nativeConversation?.canMount?.(row.sessionId) === true;
      return `<label class="desk-session-option">
        <input type="radio" name="native-session" value="${escape(row.sessionId)}"${row.sessionId === preferredId ? ' checked' : ''}>
        <span class="desk-session-title">${escape(row.displayTitle)}</span>
        <span class="desk-session-tags">${canEmbedRow ? '<span>原生直嵌</span>' : ''}${row.isCurrentHost ? '<span>当前原生窗口</span>' : ''}<span>${binding}</span></span>
      </label>`;
    }).join('');
    const canReveal = Boolean(!native && (ctx.host?.revealConversation || ctx.showHostConversation || ctx.host?.openSession));
    const dialog = ctx.dialog?.('接入原生对话', `<div class="ide-dialog">
      ${work ? `<p>目标工作：<strong>${escape(work.title || '当前工作')}</strong></p>` : ''}
      ${candidates.length ? `
        <input type="hidden" name="sessionId" value="${escape(preferredId)}">
        <fieldset class="desk-session-options" role="radiogroup" aria-labelledby="desk-session-legend">
          <legend id="desk-session-legend">选择原生对话</legend>${optionsMarkup}</fieldset>
        ${canReveal ? '<label class="ide-check"><input type="checkbox" name="revealHost"><span>接入后同时打开/展开原生对话</span></label>' : ''}
        ${!native || canBind || moduleBinding ? `<p class="ide-caption">${canBind ? '选择未关联的对话后，会把它绑定到当前工作。' : moduleBinding ? '选择未关联的对话后，会把它接入当前模块。' : '当前连接为只读接入，可在工作台查看原生对话。'}</p>` : ''}
      ` : '<p class="ide-caption">当前没有发现可接入的原生对话。</p>'}
      <p data-ide-error role="alert" class="ide-field-error"></p>
      <div class="modal-actions">
        ${newModule || newProject ? '<button type="button" class="btn" data-native-picker-new>＋ 新建原生对话并接入</button>' : ''}
        ${candidates.length ? '<button type="button" class="btn primary" data-dialog-apply>打开对话</button>' : ''}
      </div>
    </div>`, candidates.length ? async panel => {
      const errorEl = panel.querySelector('[data-ide-error]');
      const sessionId = panel.querySelector('[name="native-session"]:checked')?.value ?? panel.querySelector('[name="sessionId"]')?.value;
      const selectedRow = candidates.find(row => row.sessionId === sessionId);
      if (!selectedRow) {
        if (errorEl) errorEl.textContent = '请先选择一个原生对话。';
        return false;
      }
      const revealHost = Boolean(canReveal && panel.querySelector('[name="revealHost"]')?.checked);
      try {
        if (!await attach(selectedRow)) return false;
      } catch (error) {
        if (errorEl) errorEl.textContent = error?.message ?? '绑定原生对话失败。';
        return false;
      }
      ctx.closeDialog?.(panel);
      if (revealHost) await revealNativeSession(sessionId);
      return true;
    } : undefined);
    const newButton = dialog?.querySelector('[data-native-picker-new]');
    if (newButton) newButton.onclick = async () => {
      if (!stillHere()) return;
      if (newModule) {
        ctx.closeDialog?.(dialog);
        openModuleSessionDialog(ui(), moduleId, { onBound: openLinked });
        return;
      }
      newButton.disabled = true;
      try {
        if (await discussProject('', { allowEmptyIntake: true, createIndependent: true })) ctx.closeDialog?.(dialog);
      } finally { newButton.disabled = false; }
    };
    dialog?.addEventListener('change', event => {
      if (event.target.name !== 'native-session' || !event.target.checked) return;
      dialog.querySelector('[name="sessionId"]').value = event.target.value;
      dialog.querySelector('[data-ide-error]').textContent = '';
    });
  }

  async function openSealPackageDialog(moduleId) {
    const scope = data.scope();
    const module = data.moduleOf(moduleId);
    if (!module || !scope) { ctx.toast?.('当前模块暂不可读。'); return; }
    if (!capability('seal-combination-package')) {
      ctx.toast?.(capabilityReason('seal-combination-package'));
      return;
    }
    const moduleWorks = data.worksOfModule(moduleId);
    const currentScope = captureReadScope();
    for (let pass = 0; pass < 4; pass++) {
      const pending = [];
      for (const work of moduleWorks) {
        const ev = data.executionEvidence(work);
        const wf = work.formalBinding?.taskRef ? data.workflow(work.formalBinding.taskRef) : null;
        if (wf?.status === 'loading' && wf.pending) pending.push(wf.pending);
        for (const chainState of [ev?.candidates, ev?.checks]) {
          if (chainState?.loading && chainState.pending) pending.push(chainState.pending);
        }
      }
      if (!pending.length) break;
      await Promise.allSettled(pending);
      if (!currentScope()) return;
    }
    const projectId = scope.projectId;
    const isPinned = (ref, type = null) => exactRef(ref, projectId, type) && /^[a-f0-9]{64}$/u.test(ref.digest);
    const moduleRef = isPinned(module.semanticRef, 'business_module') ? module.semanticRef
      : isPinned(module.ref, 'business_module') ? module.ref : null;
    const combination = data.projection()?.combination;
    const allPackages = list(combination?.packages);
    const missingDeps = [];
    const dependencyRefs = [];
    for (const depId of list(module.dependencies)) {
      const locked = combination?.lock?.packages?.[depId];
      const pkg = isPinned(locked, 'project_module_package') ? locked
        : allPackages.find(item => (item.moduleRef?.object_id ?? item.modulePackage?.moduleRef?.object_id) === depId &&
          isPinned(item.ref, 'project_module_package'))?.ref ?? null;
      if (pkg) dependencyRefs.push(pkg);
      else missingDeps.push(data.moduleOf(depId)?.name || depId);
    }
    const verifiedCandidates = [];
    for (const work of moduleWorks) {
      const ev = data.executionEvidence(work);
      const wf = work.formalBinding?.taskRef ? data.workflow(work.formalBinding.taskRef) : null;
      const wfEv = wf?.status === 'available' ? wf.data?.executionEvidence : null;
      const candidates = [...list(wfEv?.candidates), ...list(ev?.candidates?.items)]
        .filter(item => (item.objectRef ?? item.ref)?.object_type === 'candidate_manifest');
      const checks = [...list(wfEv?.checks), ...list(ev?.checks?.items)];
      for (const candidate of candidates) {
        const passed = checks.find(check => check.verdict === 'pass' && sameRef(check.attemptRef, candidate.attemptRef));
        if (!passed) continue;
        const artRefs = [...list(candidate.artifactRefs), ...(candidate.artifactRef ? [candidate.artifactRef] : [])];
        for (const artRef of artRefs) {
          if (!isPinned(artRef)) continue;
          if (verifiedCandidates.some(entry => sameRef(entry.artifactRef, artRef))) continue;
          verifiedCandidates.push({
            work,
            candidate,
            check: passed,
            artifactRef: artRef,
            formalModuleRef: isPinned(wfEv?.moduleRef, 'execution_flow_module') ? wfEv.moduleRef
              : isPinned(candidate.formalModuleRef, 'execution_flow_module') ? candidate.formalModuleRef : null,
          });
        }
      }
    }
    if (!moduleRef || missingDeps.length || !verifiedCandidates.length) {
      const reasons = [];
      if (!moduleRef) reasons.push('当前快照尚未提供该模块的精确定义引用（business_module）。');
      if (!verifiedCandidates.length) reasons.push('当前模块尚无已通过独立核验的候选产出（candidate_manifest / artifact），请先完成执行与独立核验后再封包。');
      if (missingDeps.length) reasons.push(`依赖模块（${missingDeps.join('、')}）尚未封为候选包，无法固定依赖版本。`);
      ctx.dialog?.('封为模块候选包', `<div class="ide-dialog">
        <p><strong>${escape(module.name || '当前模块')}</strong> 暂不满足封包条件：</p>
        <ul>${reasons.map(reason => `<li>${escape(reason)}</li>`).join('')}</ul>
        <p data-ide-error role="alert" class="ide-field-error"></p>
      </div>`);
      return;
    }
    const existingCount = allPackages.filter(item =>
      (item.moduleRef?.object_id ?? item.modulePackage?.moduleRef?.object_id) === moduleId).length;
    const defaultVersion = `1.0.${existingCount}`;
    const seenParentKeys = new Set();
    const existingParents = [];
    for (const entry of [...list(data.modulePackages?.(moduleId)?.items), ...allPackages]) {
      const pkg = entry?.modulePackage ?? entry;
      const pkgModuleId = pkg?.moduleRef?.object_id ?? entry?.moduleRef?.object_id;
      const pkgRef = pkg?.ref ?? entry?.ref;
      if (pkgModuleId !== moduleId || !isPinned(pkgRef, 'project_module_package')) continue;
      const key = `${pkgRef.object_id}@${pkgRef.revision_id}:${pkgRef.digest}`;
      if (seenParentKeys.has(key)) continue;
      seenParentKeys.add(key);
      existingParents.push({
        ref: pkgRef,
        version: pkg?.version ?? entry?.version ?? pkgRef.revision_id,
      });
    }
    const parentFieldsHtml = existingParents.length >= 2 ? `
      <label class="ide-field"><span class="ide-field-label">父候选包 A（可选，A+B→C 整合时选两项）</span>
        <select name="parentPackageA"><option value="">不关联（单候选封包）</option>${existingParents.map((entry, idx) =>
          `<option value="${idx}">${escape(`${entry.version} · ${entry.ref.object_id}@${entry.ref.revision_id}`)}</option>`).join('')}</select>
      </label>
      <label class="ide-field"><span class="ide-field-label">父候选包 B（可选，须不同于父包 A）</span>
        <select name="parentPackageB"><option value="">不关联（单候选封包）</option>${existingParents.map((entry, idx) =>
          `<option value="${idx}">${escape(`${entry.version} · ${entry.ref.object_id}@${entry.ref.revision_id}`)}</option>`).join('')}</select>
      </label>` : '';
    ctx.dialog?.('封为模块候选包', `<div class="ide-dialog">
      <p>模块：<strong>${escape(module.name || '当前模块')}</strong></p>
      <label class="ide-field"><span class="ide-field-label">已核验候选产出</span>
        <select name="candidateIndex">${verifiedCandidates.map((entry, idx) =>
          `<option value="${idx}">${escape(`${entry.work.title || '工作'} · ${entry.artifactRef.object_id}@${entry.artifactRef.revision_id}`)}</option>`).join('')}</select>
      </label>
      <label class="ide-field"><span class="ide-field-label">候选包版本（major.minor.patch）</span>
        <input name="version" type="text" value="${escape(defaultVersion)}" placeholder="1.0.0">
      </label>${parentFieldsHtml}
      <p data-ide-error role="alert" class="ide-field-error"></p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>封为模块候选包</button></div>
    </div>`, async panel => {
      const errorEl = panel.querySelector('[data-ide-error]');
      const version = panel.querySelector('[name="version"]')?.value?.trim() ?? '';
      if (!/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.test(version)) {
        if (errorEl) errorEl.textContent = '请填写 major.minor.patch 格式的语义版本号（例如 1.0.0）。';
        return false;
      }
      const chosen = verifiedCandidates[Number(panel.querySelector('[name="candidateIndex"]')?.value ?? 0)];
      if (!chosen) {
        if (errorEl) errorEl.textContent = '请选择已核验的候选产出。';
        return false;
      }
      const rawParentA = panel.querySelector('[name="parentPackageA"]')?.value?.trim() ?? '';
      const rawParentB = panel.querySelector('[name="parentPackageB"]')?.value?.trim() ?? '';
      let parentPackageRefs = null;
      if (rawParentA !== '' || rawParentB !== '') {
        if (rawParentA === '' || rawParentB === '') {
          if (errorEl) errorEl.textContent = 'A+B→C 整合封包须同时选择父候选包 A 与父候选包 B，或均保持不关联。';
          return false;
        }
        const parentA = existingParents[Number(rawParentA)];
        const parentB = existingParents[Number(rawParentB)];
        if (!parentA || !parentB || rawParentA === rawParentB || sameRef(parentA.ref, parentB.ref)) {
          if (errorEl) errorEl.textContent = '请选择两个不同的历史父候选包（A 与 B 不能相同）。';
          return false;
        }
        parentPackageRefs = [parentA.ref, parentB.ref];
      }
      try {
        await commitContinuity('seal-combination-package', {
          moduleRef,
          artifactRef: chosen.artifactRef,
          version,
          dependencyRefs,
          ...(chosen.formalModuleRef ? { formalModuleRef: chosen.formalModuleRef } : {}),
          ...(parentPackageRefs ? { parentPackageRefs } : {}),
        }, {
          successToast: '模块候选包已封包。',
          onSuccess: () => { ctx.closeDialog?.(panel); ctx.render?.(); },
        });
        return true;
      } catch (error) {
        if (errorEl) errorEl.textContent = error?.message ?? '封为模块候选包失败。';
        return false;
      }
    });
  }

  function handleUpgradeFormal(workId) {
    const work = data.workOf(workId);
    if (!work) { ctx.toast?.('这项工作暂不可读。'); return; }
    if (!capability('prepare-formal-work') && !data.isPreview()) {
      ctx.toast?.(capabilityReason('prepare-formal-work'));
      return;
    }
    captureCurrentObjectState();
    const view = data.workView(work);
    const savedNote = ensurePersonal().note(work.id);
    const savedSample = ensurePersonal().objectState('work:' + work.id).selectedSample;
    ctx.dialog?.('升级为正式执行流 / 多方案分支尝试', `<div class="ide-dialog">
      <p><strong>${escape(view.title)}</strong></p>
      <p>将当前普通轻轨工作原位保存为正式执行流准备记录，依次进行方案设计、并行执行与验证、审阅与采用。</p>
      <ul>
        <li>完整保留当前固定依据版本：<strong>${escape(view.version.fixedTag)}</strong></li>
        <li>完整保留当前工作便笺草稿${savedNote ? `（${savedNote.length} 字）` : ''}${savedSample ? ` 与所选样本 ${escape(savedSample)}` : ''}</li>
        <li>完整保留已绑定的 ${view.bound.length} 段原生会话与 ${view.sources.length} 条来源回合</li>
        <li>建立准备后仍可随时无损「退回普通轻轨工作」</li>
      </ul>
      <p data-ide-error role="alert" class="ide-field-error"></p>
    </div>`, panel => {
      const errorEl = panel.querySelector('[data-ide-error]');
      void commitContinuity('prepare-formal-work', { workRef: work.ref }, {
        successToast: '已保存正式执行流准备，所有上下文与固定依据已原位保留。',
        onSuccess: () => {
          ctx.closeDialog?.();
          focusWork(work.id, 'execution');
        },
      }).catch(error => {
        if (errorEl) errorEl.textContent = error?.message ?? '保存正式流准备失败。';
      });
      return false;
    });
  }

  function handleCreateFormalRoot(workId) {
    const work = data.workOf(workId);
    const prep = data.readyPreparation(work);
    if (!work || !prep) { ctx.toast?.('当前工作没有可用的正式流准备记录。'); return; }
    captureCurrentObjectState();
    void commitContinuity('create-formal-root', { workRef: work.ref, preparationRef: prep.ref }, {
      successToast: '已进入正式执行流的方案设计阶段，所有原工作上下文已保留。',
      onSuccess: () => focusWork(work.id, 'execution'),
    }).catch(error => ctx.toast?.(error?.message ?? '建立正式任务失败。'));
  }

  function handleDiscardFormalPrep(workId) {
    const work = data.workOf(workId);
    const prep = data.readyPreparation(work);
    if (!work || !prep) { ctx.toast?.('当前没有可退回的准备记录。'); return; }
    captureCurrentObjectState();
    void commitContinuity('discard-formal-preparation', { workRef: work.ref, preparationRef: prep.ref }, {
      successToast: '已退回普通轻轨工作，原有草稿、样本与对话均保留。',
      onSuccess: () => focusWork(work.id, 'overview'),
    }).catch(error => ctx.toast?.(error?.message ?? '退回轻轨失败。'));
  }

  function handleEndWork(workId) {
    const work = data.workOf(workId);
    if (!work || !capability('end-work')) { ctx.toast?.('当前连接未开放结束工作。'); return; }
    ctx.dialog?.('标记普通工作完成', `<div class="ide-dialog">
      <p><strong>${escape(work.title || '当前工作')}</strong></p>
      <label class="ide-field"><span class="ide-field-label">完成说明或留存备注</span>
        <textarea name="reason" rows="3" maxlength="2000" placeholder="说明本项轻轨工作的结论或后续交接位置"></textarea>
      </label>
      <p data-ide-error role="alert" class="ide-field-error"></p>
    </div>`, panel => {
      const reason = panel.querySelector('[name="reason"]')?.value?.trim() || '已完成轻轨协作。';
      const errorEl = panel.querySelector('[data-ide-error]');
      void commitContinuity('end-work', { workRef: work.ref, reason }, {
        successToast: '工作已标记完成。',
        onSuccess: () => { ctx.closeDialog?.(); focusWork(work.id, 'results'); },
      }).catch(error => {
        if (errorEl) errorEl.textContent = error?.message ?? '结束工作失败。';
      });
      return false;
    });
  }

  function handleDecideImpact(workId) {
    const work = data.workOf(workId);
    const impact = data.impacts().find(item => item.kind === 'work' && item.id === workId);
    if (!work || !impact) { ctx.toast?.('未找到该工作的版本影响记录。'); return; }
    ctx.dialog?.('登记版本影响处置', `<div class="ide-dialog">
      <p>${escape(impact.reason || '项目需求已升版，请选择该工作的版本处置方式。')}</p>
      <label class="ide-field"><span class="ide-field-label">处置选择</span>
        <select name="disposition">
          <option value="continue-pinned">保留旧固定版继续（不覆盖历史依据）</option>
          <option value="prepare-recheck">明确同步至现行版并另起尝试</option>
          <option value="needs-review">暂缓处理，待复核</option>
        </select>
      </label>
      <label class="ide-field"><span class="ide-field-label">处置理由</span>
        <textarea name="reason" rows="3" maxlength="2000" placeholder="写明为什么保留旧版或同步新版"></textarea>
      </label>
      <p data-ide-error role="alert" class="ide-field-error">${escape(continuityBlock('decide-business-impact') ?? '')}</p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply ${continuityBlock('decide-business-impact') ? 'disabled' : ''}>记录决定</button></div>
    </div>`, panel => {
      const disposition = panel.querySelector('[name="disposition"]')?.value ?? 'continue-pinned';
      const reason = panel.querySelector('[name="reason"]')?.value?.trim() ?? '';
      const errorEl = panel.querySelector('[data-ide-error]');
      if (!reason) { if (errorEl) errorEl.textContent = '请填写处置理由。'; return false; }
      const submit = panel.querySelector('[data-dialog-apply]');
      if (submit) submit.disabled = true;
      void commitContinuity('decide-business-impact', {
        targetRef: impact.ref,
        basisRef: impact.currentBasisRef,
        expectedRef: impact.decision?.ref ?? null,
        disposition,
        reason,
      }, {
        successToast: '版本影响处置已记录。',
        onSuccess: () => { ctx.closeDialog?.(); ctx.render?.(); },
      }).catch(error => {
        if (errorEl) errorEl.textContent = error?.message ?? '记录处置失败。';
      }).finally(() => {
        if (submit) submit.disabled = Boolean(continuityBlock('decide-business-impact'));
      });
      return false;
    });
  }

  function showFindDialog() {
    const scope = data.scope();
    const kinds = Object.entries(FIND_KINDS).filter(([kind]) => kind !== 'technical' || maintenanceArchitecture(data));
    const panel = ctx.dialog?.('查找项目对象', `<div class="ide-dialog ide-finder" data-ide-finder>
      <form data-ide-find-form class="ide-find-form" role="search">
        <label class="ide-field"><span class="ide-field-label">名称、上级归属或版本</span>
          <input name="query" type="search" autocomplete="off" maxlength="160" placeholder="搜索当前快照" aria-describedby="ide-find-hint">
        </label>
        <label class="ide-field"><span class="ide-field-label">对象类型</span>
          <select name="kind"><option value="all">全部类型</option>${kinds.map(([kind, label]) => `<option value="${kind}">${label}</option>`).join('')}</select>
        </label>
      </form>
      <div class="ide-find-summary">
        <p class="ide-caption" data-ide-find-status role="status"></p>
        ${ctx.fullProjectFinder ? button('查完整项目目录', 'project-find', { kind: 'ghost', iconName: 'arrow' }) : ''}
      </div>
      <div data-ide-find-results class="ide-find-results"></div>
      <p id="ide-find-hint" class="ide-caption">可搜本机对话命名与上级路径。用 ↑ ↓ 选择，Enter 打开，Esc 返回。</p>
    </div>`);
    const finder = (panel ?? shellEl())?.querySelector('[data-ide-finder]');
    if (!finder) return;
    const form = finder.querySelector('[data-ide-find-form]');
    const { query, kind } = form.elements;
    const results = finder.querySelector('[data-ide-find-results]');
    const status = finder.querySelector('[data-ide-find-status]');
    let limit = FIND_PAGE_SIZE;
    const resultButtons = () => [...results.querySelectorAll('[data-ide-find-result]')];
    const sameScope = () => {
      const current = data.scope();
      return Boolean(scope && current?.projectId === scope.projectId && current.storeId === scope.storeId &&
        current.asOf === scope.asOf && !data.readState().stale);
    };

    function renderMatches() {
      if (!sameScope()) {
        status.textContent = scope ? '项目快照已变更，请重新打开查找。' : '当前项目快照暂不可读。';
        results.innerHTML = '';
        return;
      }
      const rows = findRows(query.value, kind.value);
      status.textContent = rows.length ? `显示 ${Math.min(limit, rows.length)} / ${rows.length} 个匹配对象` : '当前快照中没有匹配的对象。';
      results.innerHTML = rows.length ? `<ul class="ide-find-list">${rows.slice(0, limit).map(row => `<li>
        <button type="button" class="ide-find-result" data-ide-find-result="${row.kind}:${escape(enc(row.id))}"${row.moduleId
          ? ` data-module-id="${escape(row.moduleId)}" data-work-id="${escape(row.workId ?? '')}" data-attempt-id="${escape(row.attemptId ?? '')}"` : ''}>
          <span class="ide-find-kind">${FIND_KINDS[row.kind]}</span>
          <span class="ide-find-main">
            <strong>${escape(row.name)}</strong>
            ${row.paths.length ? `<small>${escape(row.paths.join('；'))}</small>` : ''}
            ${row.localLabel ? `<small>本机命名 · ${escape(row.localLabel)}</small>` : ''}
            ${row.revisions.length ? `<small>${escape(row.revisions.join(' · '))}</small>` : ''}
          </span>
          ${icon('arrow')}
        </button>
      </li>`).join('')}</ul>${limit < rows.length ? '<button type="button" class="ide-btn ide-find-more" data-kind="secondary" data-ide-find-more>显示更多结果</button>' : ''}` : '';
    }

    invalidateFindDialog = () => {
      if (!finder.isConnected) { invalidateFindDialog = null; return; }
      if (sameScope()) return;
      if (results.contains(root()?.activeElement)) query.focus();
      renderMatches();
    };
    const resetMatches = event => {
      if (event.isComposing) return;
      limit = FIND_PAGE_SIZE;
      renderMatches();
    };
    query.addEventListener('input', resetMatches);
    query.addEventListener('compositionend', resetMatches);
    kind.addEventListener('change', resetMatches);
    form.addEventListener('submit', event => {
      event.preventDefault();
      resultButtons()[0]?.click();
    });
    finder.addEventListener('keydown', event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const fromQuery = event.target === query;
      if (!fromQuery && !event.target.matches('[data-ide-find-result]')) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const buttons = resultButtons();
      if (!buttons.length) return;
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = fromQuery ? (direction > 0 ? 0 : buttons.length - 1) : buttons.indexOf(event.target) + direction;
      // At the edge, return to the filter so the search can be refined immediately.
      (buttons[next] ?? query).focus();
    });
    results.addEventListener('click', event => {
      const target = event.target.closest('[data-ide-find-result], [data-ide-find-more]');
      if (!target) return;
      if (!sameScope()) { renderMatches(); query.focus(); return; }
      if (target.hasAttribute('data-ide-find-more')) {
        const firstNew = limit;
        limit += FIND_PAGE_SIZE;
        renderMatches();
        (resultButtons()[firstNew] ?? query).focus();
        return;
      }
      ctx.closeDialog?.(panel);
      void act('ide:open-' + target.dataset.ideFindResult, target, { fromFinder: true });
    });
    renderMatches();
    query.focus();
  }

  function findRows(query, kind) {
    const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase();
    const needle = normalize(query).trim();
    const terms = needle.split(/[\s›>/\\]+/u).filter(Boolean);
    const index = data.moduleIndex();
    const person = ensurePersonal();
    const pathFor = moduleId => moduleId ? modulePathText(index.byId.get(moduleId), index.byId) : '';
    const rowFor = (kindName, id, name, paths, refs, keywords, localLabel = '') => ({
      kind: kindName, id, name, paths: [...new Set(paths.filter(Boolean))], localLabel,
      revisions: [...new Set(refs.map(ref => ref?.revision_id).filter(Boolean))], keywords,
    });
    const rows = [];
    if (kind === 'all' || kind === 'technical') {
      const architecture = maintenanceArchitecture(data);
      for (const node of architecture?.nodes ?? []) {
        rows.push(rowFor('technical', node.id, node.title, [node.parentId], [], [node.document]));
      }
    }
    if (kind === 'all' || kind === 'module') {
      for (const module of index.rows) {
        rows.push(rowFor('module', module.id, module.name ?? '模块', [pathFor(module.parentId)],
          [module.semanticRef ?? module.ref, module.presentationRef], [module.responsibility, module.parentId]));
      }
    }
    if (kind === 'all' || kind === 'work') {
      for (const work of data.works()) {
        rows.push(rowFor('work', work.id, work.title || '工作', [pathFor(work.moduleId)],
          [work.ref], [work.goal, work.moduleId]));
      }
    }
    if (kind === 'all' || kind === 'conversation') {
      const { moduleId } = scopeParts();
      const page = moduleId && data.chain({ kind: 'module-conversations', moduleId, limit: 24 }, { cachedOnly: true });
      const scoped = ['available', 'partial'].includes(page?.status) ? readModuleConversationRows(ui(), moduleId, page) : [];
      const scopedIds = new Set(scoped.map(row => row.sessionId));
      for (const session of scoped) {
        const work = data.workOf(session.workId);
        rows.push({ ...rowFor('conversation', session.sessionId, session.title || sessionLabel(session),
          [[pathFor(moduleId), work?.title].filter(Boolean).join(' › ')], [], [moduleId, work?.id], person.label(session.sessionId)),
          moduleId, workId: work?.id, attemptId: session.attemptId });
      }
      for (const session of data.sessionIndex()) {
        if (scopedIds.has(session.sessionId)) continue;
        const workPaths = session.works.map(work => [pathFor(work.moduleId), work.title || '工作'].filter(Boolean).join(' › '));
        const workModules = new Set(session.works.map(work => work.moduleId));
        const modulePaths = session.moduleIds.filter(id => !workModules.has(id)).map(pathFor);
        rows.push(rowFor('conversation', session.sessionId, session.title || sessionLabel(session),
          [...workPaths, ...modulePaths], [], [...session.moduleIds, ...session.works.map(work => work.id)], person.label(session.sessionId)));
      }
    }
    if (!terms.length) return rows;
    return rows.map(row => {
      const name = normalize(row.name);
      const id = normalize(row.id);
      const fields = [name, id, row.localLabel, ...row.paths, ...row.revisions, ...row.keywords].map(normalize);
      if (!terms.every(term => fields.some(field => field.includes(term)))) return null;
      const rank = name === needle || id === needle ? 0 : name.includes(needle) ? 1 : 2;
      return { row, rank };
    }).filter(Boolean).sort((left, right) => left.rank - right.rank).map(match => match.row);
  }

  // ---------------------------------------------------------------------
  // Action Dispatch
  // ---------------------------------------------------------------------

  function catalogReaderSelector(page) {
    if (page.kind === 'module') return '[data-registered-module-home]';
    return page.kind === 'registry' ? '[data-registered-source]' : '[data-maintenance-document]';
  }

  function focusRegisteredOrigin(page) {
    const selector = '[data-action="' + cssEscape(page.originAction) + '"]';
    ctx.focus?.([...(page.originRegion ? [page.originRegion + ' ' + selector] : []),
      '[data-architecture-overview="registered"] ' + selector, '[data-architecture-overview="registered"] button'], 'nearest');
  }

  async function act(value, target, { fromFinder = false, fromAttention = false } = {}) {
    if (typeof value !== 'string') return false;
    const parts = value.split(':');
    if (parts[0] !== 'ide') return false;
    const command = parts[1] ?? '';
    const arg = parts[2] != null ? dec(parts.slice(2).join(':')) : '';
    captureCurrentObjectState();
    try {
      switch (command) {
        case 'project-import':
        case 'project-import-project-doc':
          return projectImport.show('open');
        case 'project-import-adjust':
          return projectImport.show('adjust');
        case 'project-import-analysis':
          return projectImport.show('analysis');
        case 'project-import-analysis-source':
          return projectImport.show('analysis-source');
        case 'project-import-analysis-end':
          return projectImport.endAnalysis();
        case 'project-import-module':
          return projectImport.show('open', arg);
        case 'project-import-document': {
          try {
            const [id, path, locator] = JSON.parse(arg);
            if (id && path) return projectImport.show('open', id, { path, locator });
          } catch { /* malformed route */ }
          return true;
        }
        case 'open-technical':
          if (!maintenanceArchitecture(data)?.nodes.some(node => node.id === arg)) return true;
          if (state.surface !== 'overview') goSurface('overview', { fromFinder });
          return act('ide:' + (maintenanceArchitecture(data)?.schema === 'project-architecture/1' ? 'registered-module:' : 'maintenance-related:') + enc(arg));
        case 'home-attention':
          if (state.surface === 'overview') ctx.focus?.('[data-home-attention-title]', 'start');
          return true;
        case 'maintenance-overview': {
          const architecture = maintenanceArchitecture(data);
          if (state.surface !== 'overview' || !architecture) return true;
          const scope = data.scope();
          const previous = state.maintenanceFocus;
          const origin = previous?.projectId === scope.projectId && previous.storeId === scope.storeId &&
            previous.version === architecture.version && previous.originAction;
          state.maintenanceDocument = state.maintenanceFocus = null;
          ctx.render?.();
          if (previous?.registered && origin) {
            focusRegisteredOrigin(previous);
            return true;
          }
          ctx.focus?.(origin ? '[data-architecture-overview="maintenance"] [data-action="' +
            cssEscape(origin) + '"]' : '[data-maintenance-title]', 'nearest');
          return true;
        }
        case 'maintenance-edge': {
          const architecture = maintenanceArchitecture(data);
          const source = architecture?.nodes.find(row => row.id === dec(parts[2]));
          const targetNode = architecture?.nodes.find(row => row.id === dec(parts[3]));
          if (state.surface !== 'overview' || !source || !targetNode || !list(source.dependencies).includes(targetNode.id)) return true;
          const { projectId, storeId } = data.scope();
          const panel = ctx.dialog?.('依赖依据', `<div class="ide-dialog desk-edge-source">
            <p><strong>${escape(maintenanceTitle(source))}</strong> 依赖 <strong>${escape(maintenanceTitle(targetNode))}</strong></p>
            <p>目录版本 ${escape(architecture.version)} · <code>${escape(source.id)}</code> 的直接依赖中登记了 <code>${escape(targetNode.id)}</code>。</p>
            <button type="button" class="desk-text-button" data-edge-node="${escape(source.id)}">查看来源节点</button>
            <button type="button" class="desk-text-button" data-edge-node="${escape(targetNode.id)}">查看目标节点</button></div>`);
          for (const button of panel?.querySelectorAll?.('[data-edge-node]') ?? []) {
            button.onclick = () => {
              ctx.closeDialog?.(panel);
              if (data.scope()?.projectId === projectId && data.scope()?.storeId === storeId &&
                  maintenanceArchitecture(data)?.version === architecture.version) void act('ide:maintenance-related:' + enc(button.dataset.edgeNode), target);
            };
          }
          return true;
        }
        case 'maintenance-focus':
        case 'maintenance-related': {
          const architecture = maintenanceArchitecture(data);
          const node = architecture?.nodes.find(row => row.id === arg);
          if (!node || state.surface !== 'overview') return true;
          const { projectId, storeId } = data.scope();
          const selection = { id: node.id, version: architecture.version, projectId, storeId };
          const previous = state.maintenanceFocus;
          if (target?.closest?.('[data-architecture-overview="maintenance"]')) selection.originAction = target.dataset?.action;
          else if (previous?.version === selection.version && previous.projectId === projectId && previous.storeId === storeId)
            selection.originAction = previous.originAction;
          if (previous?.id !== selection.id || previous.version !== selection.version ||
              previous.projectId !== projectId || previous.storeId !== storeId) state.maintenanceDocument = null;
          state.maintenanceFocus = selection;
          ctx.render?.();
          ctx.focus?.(target?.closest?.('[data-maintenance-hierarchy]') ?
            '[data-maintenance-hierarchy] [aria-current="true"]' : '[data-maintenance-focus-title]', 'nearest');
          return true;
        }
        case 'maintenance-close': {
          const previous = state.maintenanceDocument;
          const id = previous?.id;
          const parent = previous?.parentPage;
          state.maintenanceDocument = parent ?? null;
          if (previous?.registered) state.maintenanceFocus = parent ?? null;
          ctx.render?.();
          if (parent) {
            const reader = catalogReaderSelector(parent);
            ctx.focus?.([reader + ' ' + previous.returnSelector, reader], 'nearest');
          } else if (previous?.registered) {
            focusRegisteredOrigin(previous);
          } else if (id) ctx.focus?.('.desk-maintenance-focus [data-action="' +
            cssEscape('module-ide:ide:maintenance-document:' + encodeURIComponent(id)) + '"]', 'nearest');
          return true;
        }
        case 'maintenance-locate':
          if (state.surface === 'overview') ctx.focus?.('.desk-maintenance nav [data-action="' +
            cssEscape('module-ide:ide:maintenance-focus:' + encodeURIComponent(arg)) + '"]', 'nearest');
          return true;
        case 'open-requirement-editor':
          if (state.surface !== 'overview' || state.focus.level !== 'project' || state.maintenanceDocument) {
            state.maintenanceDocument = state.maintenanceFocus = null;
            await goSurface('overview');
          }
          openRequirementEditor();
          return true;
        case 'module-record-open':
          await openModuleRecord(arg);
          return true;
        case 'cross-handoff-document': {
          let parts;
          try { parts = JSON.parse(arg); } catch { return true; }
          if (Array.isArray(parts) && parts.length === 2 && parts.every(part => typeof part === 'string')) {
            await openModuleRecord(parts[1], parts[0]);
          }
          return true;
        }
        case 'cross-handoff-locate':
          if (currentModuleEvidence()?.entries.some(entry => entry.id === arg)) {
            ctx.focus?.('[data-cross-handoff="' + cssEscape(arg) + '"]', 'nearest');
          }
          return true;
        case 'cross-handoff-continue':
        case 'cross-handoff-copy':
          await startCrossPlatformHandoff(arg, command === 'cross-handoff-copy');
          return true;
        case 'cross-handoff-save':
          await showCrossPlatformHandoffEditor(arg === 'module');
          return true;
        case 'module-record-close': {
          const reader = moduleReader;
          moduleReader = null;
          ctx.render?.();
          if (reader) ctx.focus?.('[data-action="' + cssEscape(reader.action) + '"]', 'nearest');
          return true;
        }
        case 'module-native-open':
        case 'module-native-link':
        case 'module-native-link-work':
          await useModuleNativeSession(arg, command, target);
          return true;
        case 'module-context-copy':
        case 'module-context-discuss': {
          const evidence = currentModuleEvidence();
          if (!evidence) return true;
          const copied = await copyText(moduleContext(evidence), '模块上下文');
          if (copied && command === 'module-context-discuss' && currentModuleEvidence()?.key === evidence.key) {
            if (canDiscussProject()) await openProjectDiscussion();
            else await ctx.openProjectManagementSession?.();
          }
          return true;
        }
        case 'registered-module':
        case 'registered-edge':
        case 'maintenance-document': {
          const architecture = maintenanceArchitecture(data);
          const registered = architecture?.schema === 'project-architecture/1';
          const registry = command === 'registered-edge';
          const moduleHome = command === 'registered-module';
          if (moduleHome && !registered) return true;
          let id = arg, providerId;
          if (registry) {
            if (!registered) return true;
            let pair;
            try { pair = JSON.parse(arg); } catch { return true; }
            if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(key => typeof key === 'string')) return true;
            [id, providerId] = pair;
          }
          const node = architecture?.nodes.find(row => row.id === id);
          if (!node || state.surface !== 'overview' || (registry
            ? !node.dependencies.includes(providerId) : !moduleHome && !ctx.readMaintenanceDocument)) return true;
          const scope = data.scope();
          const focus = { id: node.id, version: architecture.version, projectId: scope.projectId, storeId: scope.storeId };
          const previous = state.maintenanceFocus;
          if (registered) {
            focus.registered = true;
            focus.catalogDigest = architecture.source?.sha256;
            const parentRead = state.maintenanceDocument;
            const nested = parentRead?.registered && parentRead.catalogDigest === focus.catalogDigest && parentRead.projectId === focus.projectId &&
              parentRead.storeId === focus.storeId && parentRead.version === focus.version;
            focus.originAction = nested ? parentRead.originAction : target?.dataset?.action || 'module-ide:' + value;
            focus.originRegion = nested ? parentRead.originRegion : target?.closest?.('[data-architecture-overview="registered"]')
              ? '[data-architecture-overview="registered"]' : '[data-registered-module-detail]';
            if (nested) {
              // Re-reading a failed page keeps the original return destination.
              const samePage = parentRead.id === id && parentRead.kind === (registry ? 'registry' : moduleHome ? 'module' : undefined) &&
                parentRead.providerId === providerId;
              focus.parentPage = samePage ? parentRead.parentPage : parentRead;
              focus.returnSelector = samePage ? parentRead.returnSelector : '[data-action="' +
                cssEscape(target?.dataset?.action || 'module-ide:' + value) + '"]';
              if (!samePage && registry && parentRead.kind === 'module') focus.returnSelector += '[data-registered-edge-label]';
              if (!samePage && target?.dataset?.documentFragment) focus.returnSelector += '[data-document-fragment="' +
                cssEscape(target.dataset.documentFragment) + '"]';
            }
          } else if (previous?.id === focus.id && previous.version === focus.version && previous.projectId === focus.projectId &&
              previous.storeId === focus.storeId) focus.originAction = previous.originAction;
          const pending = registry ? { ...focus, kind: 'registry', providerId } : { ...focus, document: node.document };
          if (moduleHome) pending.kind = 'module';
          if (registry && (!architecture.source || !ctx.readProjectArchitectureSource)) pending.projectedOnly = true;
          if (moduleHome && !ctx.readMaintenanceDocument) pending.projectedOnly = true;
          state.maintenanceFocus = focus;
          state.maintenanceDocument = pending;
          ctx.render?.();
          const reader = catalogReaderSelector(pending);
          ctx.focus?.(reader, 'nearest');
          if (pending.projectedOnly) return true;
          const current = () => {
            const latest = maintenanceArchitecture(data);
            let openPage = state.maintenanceDocument;
            while (openPage && openPage !== pending) openPage = openPage.parentPage;
            return openPage === pending && state.surface === 'overview' &&
              data.scope()?.projectId === scope.projectId && data.scope()?.storeId === scope.storeId &&
              latest?.version === pending.version && latest?.source?.sha256 === pending.catalogDigest &&
              latest.nodes.some(row => row.id === node.id && row.document === node.document);
          };
          try {
            const document = registry ? await ctx.readProjectArchitectureSource(node.id) : await ctx.readMaintenanceDocument(node.id);
            if (!current()) return true;
            if (document?.projectId !== scope.projectId || document.storeId !== scope.storeId || document.nodeId !== node.id) {
              throw new Error('文档与当前节点不匹配');
            }
            if (registry) {
              const index = document.entry?.depends_on?.indexOf(providerId);
              if (document.document !== architecture.source.path || document.sha256 !== pending.catalogDigest ||
                  document.locator !== node.sourceLocator || document.entry?.node_id !== node.id ||
                  !Array.isArray(document.entry.depends_on) || !(index >= 0)) throw new Error('资料依赖与登记原件不匹配');
              pending.record = document;
              pending.pointer = document.locator + '/depends_on/' + index;
            } else {
              if (document.document !== node.document || typeof document.body !== 'string' ||
                  (pending.catalogDigest && document.registrySha256 !== pending.catalogDigest)) throw new Error('模块原件与登记目录不匹配');
              pending.body = document.body;
            }
          } catch {
            if (!current()) return true;
            pending.failed = true;
          } finally {
            if (state.maintenanceDocument === pending && current()) {
              const activeAction = moduleHome && activeElementInShell()?.dataset?.action;
              ctx.render?.();
              const fragment = target?.dataset?.documentFragment;
              if (activeAction) ctx.focus?.([reader + ' [data-action="' + cssEscape(activeAction) + '"]', reader], 'nearest');
              else ctx.focus?.(fragment ? [reader + ' [data-document-anchor="' + cssEscape(fragment) + '"]', reader] : reader, 'start');
            } else if (state.maintenanceDocument === pending) state.maintenanceDocument = null;
          }
          return true;
        }
        case 'attention-toggle':
          if (!readAttention()?.available) return true;
          attentionOpen = !attentionOpen;
          ctx.render?.();
          if (!attentionOpen) ctx.focus?.('[data-ide-attention-toggle]');
          return true;
        case 'attention-dismiss':
          backgroundActivity.dismiss();
          ctx.render?.();
          ctx.focus?.('[data-ide-attention-toggle]');
          return true;
        case 'attention-open': {
          const model = readAttention(true);
          const item = model?.items.find(row => row.key === arg);
          if (!item) {
            ctx.render?.();
            ctx.toast?.('这条提醒已变更，请核对当前记录。');
            return true;
          }
          attentionOpen = false;
          if (model.cue?.key === item.key) backgroundActivity.dismiss();
          if (item.kind === 'skill') {
            openOntology('skills', item.moduleId, null, { fromAttention: true, skillObservationRef: item.recordRef });
            return true;
          }
          return act(item.action, { dataset: { workId: item.workId, moduleId: item.moduleId, sourceTurn: item.turn } }, { fromAttention: true });
        }
        case 'phase-approval': {
          const scene = phaseApprovalScene();
          phaseApprovals.open(pendingDeliveryApproval(data, scene?.work), phaseSceneKey(scene), true);
          return true;
        }
        case 'phase-approval-origin': {
          const scene = phaseApprovalScene();
          const panel = target?.closest('[data-ide-phase-approval]');
          if (panel && pendingDeliveryApproval(data, scene?.work)?.key !== panel.dataset.idePhaseApproval) return true;
          const origin = verifiedFormalSession(data, currentFormalTask(data, scene?.work));
          if (origin && ctx.host?.openSession) {
            if (panel) ctx.closeDialog?.(panel.closest('.dialog'));
            try { await ctx.host.openSession(origin.id); }
            catch { ctx.toast?.('暂时无法打开正式任务原对话。'); }
          }
          return true;
        }
        case 'ontology':
          openOntology(parts[2], dec(parts[3] ?? '') || null, target?.dataset?.governanceOriginWork, { target, fromAttention });
          return true;
        case 'ontology-return': {
          if (!returnTo(state.sceneOrigin)) goSurface('overview');
          return true;
        }
        case 'settings':
          state.settingsOpen = !state.settingsOpen;
          imageTickets.plate++;
          imageTickets.mascot++;
          if (state.settingsOpen && ctx.readProfile) {
            const origin = personalScope;
            void Promise.resolve().then(() => ctx.readProfile()).then(result => {
              if (origin === personalScope) {
                state.profile = result?.data?.schema === 'profile.view/1' ? result.data : result;
                ctx.render?.();
              }
            }).catch(error => {
              if (origin === personalScope) {
                state.profile = {
                  status: 'error',
                  code: error?.code ?? null,
                  message: String(error?.message ?? '暂时无法读取学习画像，请核对当前项目连接与权限。'),
                };
                ctx.render?.();
              }
            });
          }
          ctx.render?.();
          queueMicrotask(() => shellEl()?.querySelector?.(state.settingsOpen ? '.desk-settings button' : '[aria-label="设置"]')?.focus?.());
          return true;
        case 'appearance-import':
          if (state.settingsOpen) ctx.openAppearanceImport?.();
          return true;
        case 'appearance-choice': {
          if (!state.settingsOpen) return true;
          const [key, value] = arg.split(':');
          if (key !== 'theme' && key !== 'density') return true;
          ctx.setAppearance?.(key, value);
          const selected = ctx.appearance?.()?.[key] ?? value;
          const prefix = `module-ide:ide:appearance-choice:${key}:`;
          for (const radio of shellEl()?.querySelectorAll?.(`[data-action^="${prefix}"]`) ?? []) {
            const checked = radio.dataset.action === prefix + selected;
            radio.setAttribute('aria-checked', String(checked));
            radio.tabIndex = checked ? 0 : -1;
          }
          return true;
        }
        case 'plate-choice':
          if (state.settingsOpen && Object.hasOwn(FIRST_SHEET_PLATES, arg)) {
            imageTickets.plate++;
            if (!personal.setFirstSheetPlate(arg)) ctx.toast?.('浏览器未能保存首屏选择，本次仍可使用。');
            updatePlate();
            renderSettingsChoice(target);
          }
          return true;
        case 'mascot-skin-choice':
          if (state.settingsOpen && Object.hasOwn(MASCOT_SKINS, arg)) {
            saveMascotPrefs({ skin: arg }, browserWindow);
            renderSettingsChoice(target);
          }
          return true;
        case 'appearance-preset':
          if (state.settingsOpen) ctx.applyAppearancePreset?.(arg);
          return true;
        case 'plate-image-clear':
          if (state.settingsOpen) {
            imageTickets.plate++;
            if (!personal.setFirstSheetCustomImage('')) ctx.toast?.('已恢复角色立绘，浏览器未能保存更改。');
            updatePlate();
            shellEl()?.querySelector('[data-desk-plate-image]')?.focus();
          }
          return true;
        case 'appearance-reset':
          if (state.settingsOpen) ctx.resetAppearancePack?.();
          return true;
        case 'read-context': {
          const work = scopeParts().work;
          const task = work?.formalBinding?.taskRef;
          const watermark = data.scope()?.asOf;
          if (!task || work.id !== arg || typeof ctx.renderContext !== 'function') return true;
          if (state.contextRead?.pending && state.contextRead.current()) return true;
          const current = captureReadScope();
          if (!/^\d+$/.test(watermark ?? '')) {
            state.contextRead = { current, workId: work.id, text: '当前项目快照尚未核对。请刷新当前视图后再读取任务材料。' };
            ctx.render?.();
            return true;
          }
          const budget = personal.get().tokenBudget ?? 1200;
          const read = state.contextRead = { current, workId: work.id, watermark, pending: true, text: '正在读取任务材料…' };
          try {
            ctx.render?.();
            if (!current()) return true;
            const result = await ctx.renderContext(task, budget, watermark, work.id);
            read.denied = result?.status === 'denied' || result?.code === 'PERMISSION_DENIED';
            const card = result?.card ?? result?.data?.card;
            if (!read.denied && typeof card === 'string' && card.trim()) read.card = card;
            read.text = read.denied ? '当前会话无权读取这项任务的材料。'
              : result?.reason || '未返回可读的任务材料。';
          } catch (error) {
            read.denied = error?.status === 403 || error?.code === 'PERMISSION_DENIED';
            read.text = read.denied ? '当前会话无权读取这项任务的材料。' : '暂时无法读取任务材料。';
          } finally {
            read.pending = false;
            if (state.contextRead === read && current()) {
              const reveal = activeElementInShell()?.dataset?.ideFocusKey === 'read-context:' + work.id;
              ctx.render?.();
              if (reveal) ctx.focus?.('[data-task-context-result]', 'nearest');
            }
          }
          return true;
        }
        case 'theme': ctx.toggleTheme?.(); return true;
        case 'desk-back':
          if (state.sourceReturn && returnTo(state.sourceReturn)) return true;
          if (scopeParts().governed) return act('ide:ontology-return');
          if (state.surface === 'conversations' && scopeParts().moduleId) focusModule(scopeParts().moduleId);
          else if (state.focus.level === 'work' && state.focus.moduleId) focusModule(state.focus.moduleId);
          else goSurface('overview');
          return true;
        case 'dock-session': {
          const scene = scopeParts();
          const dock = desktopDock(ui(), scene);
          if (!dock?.sessions.some(row => row.sessionId === arg)) return true;
          if (dock.native && !scene.work && !scene.moduleId) ensurePersonal().get().explicitProjectProposalSession = arg;
          state.returnDockPickerFocus = target?.matches?.('.desk-session-menu button') === true;
          if (state.surface === 'conversations') { focusConversation(arg, { moduleId:scene.moduleId, workId:scene.work?.id }); return true; }
          state.dockSelections.set(JSON.stringify([scene.moduleId, scene.work?.id ?? null]), arg);
          state.shouldRestoreFocus = true;
          ctx.render?.();
          return true;
        }
        case 'native-send': await sendNativeReply(arg); return true;
        case 'native-send-project-seed': {
          const seed = ensurePersonal().get().projectNativeSeeds?.get(arg);
          if (!seed?.auto || seed.retry) await sendProjectSeed(arg);
          return true;
        }
        case 'native-new-project':
          await discussProject('', { allowEmptyIntake: true, createIndependent: true });
          return true;
        case 'native-model': {
          if (state.nativeEmbedded) return true;
          const picker = shellEl()?.querySelector?.('.desk-model-picker');
          if (picker) picker.open = false;
          if (await nativeConversation.setModel(state.nativeTarget, arg)) {
            ctx.toast?.('已切换模型');
            ctx.render?.();
          }
          return true;
        }
        case 'native-compact': {
          if (!state.nativeEmbedded && state.nativeTarget?.sessionId === arg && await nativeConversation.compact(state.nativeTarget)) {
            ctx.toast?.('已发送对话压缩指令。');
            ctx.render?.();
          }
          return true;
        }
        case 'native-prefill-records': {
          const target = nativeTarget();
          if (state.nativeEmbedded || !target) return true;
          const reply = () => shellEl()?.querySelector?.('[data-native-reply]');
          const field = reply();
          if (nativeReplyIsComposing(field)) return true;
          const draft = personal.draft('native-reply', target.editor);
          const text = draft.startsWith('$records') ? draft : '$records ' + draft;
          personal.setDraft('native-reply', text, target.editor);
          if (field) field.value = text;
          ctx.render?.();
          const editor = reply();
          if (editor?.focus) editor.focus({ preventScroll: true });
          else ctx.focus?.('[data-native-reply]', 'nearest');
          editor?.setSelectionRange?.(text.length, text.length);
          return true;
        }
        case 'native-quote': setNativeReplyQuote(arg); return true;
        case 'native-quote-remove': setNativeReplyQuote(); return true;
        case 'native-refresh': await nativeConversation.refresh(); return true;
        case 'native-older': await nativeConversation.loadOlder(); return true;
        case 'native-panel-retry':
        case 'native-panel-open': {
          const current = () => {
            const panel = nativeTarget();
            return nativePanelRequired && panel && panel.key === target?.dataset?.nativePanelKey &&
              (ctx.currentConversationId ?? '') === target.dataset.nativePanelHost &&
              ctx.isReadScopeCurrent?.() !== false && ctx.isHostVisible?.() !== false ? panel : null;
          };
          const panel = current();
          if (!panel) return true;
          if (command === 'native-panel-retry') {
            embeddedConversation.retry(panel);
            return true;
          }
          if (embeddedConversation.status(panel) !== 'already-open') return true;
          if (!await verifyNative(panel.sessionId)) {
            if (current()) ctx.toast?.('暂时无法核对这段原生对话。');
            return true;
          }
          if (!current() || embeddedConversation.status(panel) !== 'already-open') return true;
          if (panel.sessionId === ctx.currentConversationId) await revealNativeSession(panel.sessionId);
          else await ctx.host?.openSession?.(panel.sessionId);
          return true;
        }
        case 'native-embed-retry':
          if (nativePanelRequired) return true;
          if (state.nativeTarget && nativeEmbedFor(state.nativeTarget.sessionId)) embeddedConversation.retry(state.nativeTarget);
          return true;
        case 'dock-older': await loadDialoguePage(); return true;
        case 'focus-section': {
          if (arg === 'confirmation') {
            const title = shellEl()?.querySelector('[data-work-confirmation] h2');
            title?.scrollIntoView?.({block:'nearest'});
            title?.focus?.({preventScroll:true});
            return true;
          }
          const section = shellEl()?.querySelector?.('[data-governance-kind]');
          const selector = {versions:'[data-governance-decision] textarea', skills:'[data-governance-section="skill-uses"]',
            errors:'[data-governance-error-draft]'}[arg];
          const target = section?.querySelector?.(selector) ?? section?.querySelector?.('[data-version-work]');
          if (target) {
            if (target.tagName === 'SECTION') target.tabIndex = -1;
            target.scrollIntoView?.({block:'nearest'});
            target.focus?.({preventScroll:true});
          }
          else ctx.toast?.('当前没有待处理的记录。');
          return true;
        }
        case 'dock-copy':
        case 'dock-handoff': {
          const scene = scopeParts();
          const row = desktopDock(ui(), scene)?.session;
          if (row) {
            const body = [row.name || row.title, scene.work && handoffPayload(scene.work), personal.draft('dock')].filter(Boolean).join('\n\n');
            if (!await copyText(body, '交接摘要')) return true;
            if (command === 'dock-handoff' && ctx.host?.openSession) await ctx.host.openSession(row.sessionId);
          }
          return true;
        }
        case 'dock-intake':
          return studioAction('intake');
        case 'dock-intake-save': {
          if (scopeParts().moduleId) return true;
          const text = personal.draft('dock').trim();
          if (text && capability('save-basis-intake')) {
            await commitContinuity('save-basis-intake', {text,expectedRef:data.projection()?.intake?.ref ?? null}, {successToast:'原始需求已登记。'});
          }
          ctx.studioAction?.('project-studio:intake', null);
          return true;
        }
        case 'module-session-new':
          if (arg) openModuleSessionDialog(ui(),arg);
          return true;
        case 'locate-attempt': {
          const workId = dec(parts[2] ?? ''), attemptId = dec(parts[3] ?? '');
          if (!data.workOf(workId) || !attemptId) return true;
          state.pendingReference = {kind:'attempt',id:attemptId,workId};
          return act('ide:open-execution:' + enc(workId), target);
        }
        case 'dock-ref': {
          const ref = state.dockRefs[Number(arg)];
          if (!ref) return true;
          if (revealCanvasReference(shellEl(), ref)) return true;
          const id = ref.object_id || ref.id;
          if (data.workOf(ref.workId || id)) focusWork(ref.workId || id, 'overview');
          else if (data.moduleOf(ref.moduleId || id)) focusModule(ref.moduleId || id);
          else if (['business_requirement','requirement'].includes(ref.object_type || ref.kind)) goSurface('overview');
          else if (ref.revision_id) openOntology('versions',scopeParts().moduleId);
          queueMicrotask(() => {
            if (!revealCanvasReference(shellEl(), ref) && ref.digest) showRecordDialog(ref);
          });
          return true;
        }
        case 'refresh': {
          moduleRecordCache.clear();
          const origin = data.scope();
          const feedback = state.upgradeFeedback;
          void nativeConversation.refresh();
          data.invalidate();
          await ctx.refresh?.();
          await reconcileWrites(origin);
          if (feedback && feedback === state.upgradeFeedback) {
            const journal = upgradeJournal();
            const read = data.readState();
            const intent = journal?.intents.get(feedback.sessionId);
            if (journal?.scope.projectId === origin?.projectId && journal?.scope.storeId === origin?.storeId &&
                read.status === 'available' && !read.stale &&
                (!intent || upgradeSteps(intent).every(action => !intent.keys.has(action) || intent.confirmed.has(action)))) {
              state.upgradeFeedback = null;
            }
          }
          ctx.render?.();
          return true;
        }
        case 'find':
          showFindDialog();
          return true;
        case 'motion':
          state.motionOff = !state.motionOff;
          ensurePersonal().setMotion(!state.motionOff);
          ctx.setMotion?.(!state.motionOff);
          syncMotion();
          if (state.motionOff) background?.pause?.(); else background?.resume?.();
          ctx.render?.();
          return true;
        case 'general-workbench':
          ctx.openGeneralWorkbench?.();
          return true;
        case 'legacy-menu':
        case 'workspace-tools':
          ctx.toggleTools?.();
          return true;
        case 'host-connection':
          ctx.showHostProjectConnection?.();
          return true;
        case 'project-management-session':
          if (ctx.openProjectManagementSession && await ctx.openProjectManagementSession() === false) {
            ctx.toast?.('项目管理会话尚未打开，请核对当前会话后重试。');
          }
          return true;
        case 'surface':
          if (arg === 'project-versions') openOntology('versions', scopeParts().moduleId); else if (arg && IDE_VIEWS.has(arg)) goSurface(arg);
          return true;
        case 'home-map':
          if (['modules', 'progress'].includes(arg)) {
            ensurePersonal().update(value => { value.homeMapView = arg; });
            ctx.render?.();
            ctx.focus?.(`[data-home-map="${arg}"]`, 'nearest');
          }
          return true;
        case 'business-overview-edge':
        case 'business-map-edge':
        case 'business-map-relations': {
          const detailModule = state.focus.level === 'module' && state.focus.id;
          if (!['overview', 'modules'].includes(state.surface) || state.focus.level !== 'project' && !detailModule) return true;
          let ids;
          try { ids = JSON.parse(arg); } catch { return true; }
          if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2 || !ids.every(id => typeof id === 'string' && id)) return true;
          const [id, provider] = ids;
          if (detailModule && !ids.includes(detailModule)) return true;
          const index = data.moduleIndex();
          if (!index.byId.has(id) || index.byId.get(id).archived) return true;
          if (!provider) {
            if (command === 'business-map-relations') restoreLegacy('project-relations', { kind: 'relations', id });
            return true;
          }
          const edge = edgesOf(index).find(row => row.kind === 'dependency' && row.to === id && row.from === provider);
          if (!edge) {
            ctx.toast?.('这条模块关系当前暂不可读。');
            return true;
          }
          const source = index.byId.get(id), peer = index.byId.get(provider);
          const scope = data.scope();
          if (!scope) return true;
          const portable = list(edge.portableDeclarations);
          const hard = edge.hasHardDependency ?? !portable.length;
          const declaration = hard ? list(source.dependencies).find(item => item?.moduleId === provider) : null;
          const version = declaration?.basisRef?.revision_id ?? source.semanticRef?.revision_id ?? source.ref?.revision_id;
          const titleFor = businessMapTitles(index, index.rows.filter(row => !row.archived));
          const name = row => escape(titleFor(row));
          const hardRecord = hard ? `<p>当前项目已读记录 · 水位 ${escape(scope.asOf)}${version ? ' · 模块记录版本 ' + escape(version) : ''}</p>
            ${declaration?.note ? '<p>' + escape(declaration.note) + '</p>' : ''}
            ${ctx.readDirectory ? '<button type="button" data-business-relation-directory>查看完整关系记录</button>' : ''}` : '';
          const panel = ctx.dialog?.(hard ? '模块依赖依据' : '模块关系依据', `<div class="ide-dialog desk-edge-source">
            ${hard ? `<p><strong>${name(source)}</strong> 依赖 <strong>${name(peer)}</strong>。</p>` :
              `<p><strong>${name(source)}</strong> 的工程清单登记了来自 <strong>${name(peer)}</strong> 的关系。</p>`}
            <p>${name(peer)} → ${name(source)} · ${escape(edge.label)}</p>
            ${hard && portable.length ? `<section data-business-hard-source><h3>项目库直接依赖</h3>${hardRecord}</section>` : hardRecord}
            ${portableEdgeSources(portable)}</div>`);
          const complete = hard && panel?.querySelector?.('[data-business-relation-directory]');
          if (complete) complete.onclick = () => {
            ctx.closeDialog?.(panel);
            const current = data.scope();
            if (current?.projectId === scope.projectId && current.storeId === scope.storeId && current.asOf === scope.asOf)
              restoreLegacy('project-relations', { kind: 'relations', id, direction: 'dependencies', edge: JSON.stringify([id, 'dependencies', provider]) });
          };
          return true;
        }
        case 'home-product':
          if (typeof target?.dataset?.productNode === 'string' && target.dataset.productNode === arg) {
            ensurePersonal().update(value => { value.homeProductNode = arg; });
            state.homeProductNotice = null;
            ctx.render?.();
            const selected = `.desk-product-groups [data-action="module-ide:ide:home-product:${enc(arg)}"]`;
            ctx.focus?.(target.dataset.productTraceChoice === undefined ? [selected, '[data-product-detail-focus]'] :
              ['[data-product-trace-current]', selected], 'nearest');
          }
          return true;
        case 'create-product-object':
        case 'edit-product-status':
          openProductDraft(command === 'create-product-object' ? 'create' : 'status', arg);
          return true;
        case 'rebase-product-draft':
          rebaseProductDraft();
          return true;
        case 'cancel-product-draft': {
          const draft = state.homeProductDraft;
          if (!draft || draft.submitting) return true;
          state.homeProductDraft = null;
          ctx.render?.();
          ctx.focus?.([draft.mode === 'create' ? '[data-action$=":create-product-object"]' :
            '[data-action^="module-ide:ide:edit-product-status:"]', '[data-product-detail-focus]'], 'nearest');
          return true;
        }
        case 'copy-product-declaration':
          void copyText(productDeclarationExample, '产品对象登记示例');
          return true;
        case 'legacy':
          if (arg) restoreLegacy(arg);
          return true;
        case 'legacy-work': {
          const [workId, tab] = String(parts[2] ?? '').split('~');
          restoreLegacy('conversations', { kind: 'work', id: dec(workId ?? ''), tab: tab || 'overview' });
          return true;
        }
        case 'legacy-module':
          restoreLegacy('modules', { kind: 'module', id: arg, tab: 'overview' });
          return true;
        case 'studio':
          return await studioAction(parts.slice(2).join(':'), target);
        case 'open-module':
          if (arg) focusModule(arg, fromFinder, sourceLocation(target));
          else goSurface('modules');
          return true;
        case 'open-work-details': {
          const previous = sourceLocation(target);
          const current = captureReadScope();
          const source = data.workOf(state.focus?.id);
          const linked = continuationOwners.get(unresolvedWrites().get('continue-work')) === arg ||
            [source?.continuation?.successorRef, source?.continuedFrom?.workRef].some(ref =>
              ref?.object_id === arg && exactRef(ref, data.scope()?.projectId, 'project_work'));
          const work = data.workOf(arg) ?? (linked ? await readContinuedWork(data, arg) : null);
          if (work && current()) focusWork(arg, 'details', fromFinder, fromAttention, previous);
          else if (linked && current()) ctx.toast?.('关联工作的当前详情暂不可读。');
          return true;
        }
        case 'open-work': {
          const [workId, tab] = splitWorkValue(parts);
          if (workId) focusWork(workId, tab, fromFinder, false, sourceLocation(target));
          return true;
        }
        case 'open-work-diff': {
          const [workId] = splitWorkValue(parts);
          const work = data.workOf(workId);
          if (work) await openOntology('versions', work.moduleId, work.id, { target, fromFinder, fromAttention });
          else ctx.toast?.('当前记录未读到这项工作，刷新后可重新对照。');
          return true;
        }
        case 'open-execution': {
          const [workId] = splitWorkValue(parts);
          const previous = sourceLocation(target);
          if (workId) {
            state.execWorkId = workId;
            state.execModuleFilter = data.workOf(workId)?.moduleId ?? null;
            state.focus = { level: 'work', id: workId };
          }
          goSurface('execution', { previous, resetModule: false, capture: false });
          return true;
        }
        case 'open-module-execution': {
          const previous = sourceLocation(target);
          state.execModuleFilter = arg || null;
          state.execWorkId = null;
          state.focus = arg ? { level: 'module', id: arg } : { level: 'project' };
          goSurface('execution', { previous, resetModule: false, capture: false });
          return true;
        }
        case 'exec-scope': {
          state.execModuleFilter = arg === 'all' ? null : (arg || null);
          state.execWorkId = null;
          if (state.execModuleFilter) state.focus = { level: 'module', id: state.execModuleFilter };
          else state.focus = { level: 'project' };
          ctx.render?.();
          return true;
        }
        case 'exec-select': {
          if (state.execModuleFilter && data.workOf(arg)?.moduleId !== state.execModuleFilter) return true;
          state.execWorkId = arg || null;
          if (arg) state.focus = { level: 'work', id: arg };
          ctx.render?.();
          return true;
        }
        case 'version-scope': {
          state.versionWorkId = arg === 'project' ? null : (arg || null);
          state.versionDiffOpen = true;
          ctx.render?.();
          return true;
        }
        case 'home-expand': {
          state.homeExpandedWorkId = state.homeExpandedWorkId === arg ? null : arg;
          ctx.render?.();
          return true;
        }
        case 'toggle-l2': {
          const workId = dec(parts[2] ?? '');
          const section = dec(parts[3] ?? '');
          if (workId && section) {
            const objKey = 'work:' + workId;
            const prev = ensurePersonal().objectState(objKey).expandedL2 ?? {};
            ensurePersonal().patchObjectState(objKey, { expandedL2: { [section]: !prev[section] } });
            ctx.render?.();
          }
          return true;
        }
        case 'toggle-l3': {
          const objKey = arg || currentObjectKey();
          const prev = ensurePersonal().objectState(objKey);
          ensurePersonal().patchObjectState(objKey, { l3Open: !prev.l3Open });
          ctx.render?.();
          return true;
        }
        case 'select-sample': {
          const workId = dec(parts[2] ?? '');
          const sampleId = dec(parts.slice(3).join(':') ?? '');
          if (workId && sampleId) {
            const key = state.focus.level === 'conversation' && state.focus.workId === workId ? currentObjectKey() : 'work:' + workId;
            ensurePersonal().patchObjectState(key, { selectedSample: sampleId });
            state.shouldRestoreFocus = true;
            ctx.render?.();
          }
          return true;
        }
        case 'copy-id': {
          if (arg) void copyText(arg, '技术标识');
          return true;
        }
        case 'conversation-upgrade':
          await requestConversationUpgrade(arg);
          return true;
        case 'upgrade-formal':
          if (arg) {
            const intent = state.surface === 'conversations' && upgradeJournal()?.intents.get(state.selectedSessionId);
            if (intent?.workRef?.object_id === arg) await requestConversationUpgrade(state.selectedSessionId);
            else handleUpgradeFormal(arg);
          }
          return true;
        case 'create-formal':
          if (arg) handleCreateFormalRoot(arg);
          return true;
        case 'discard-formal':
          if (arg) handleDiscardFormalPrep(arg);
          return true;
        case 'load-work-sessions':
          if (state.focus?.level === 'work' && state.focus.id === arg && data.workOf(arg)?.directoryOnly) {
            data.workSessionDirectory(arg, true);
            ctx.render?.();
          }
          return true;
        case 'check-continuation-record': {
          let relation;
          try { relation = JSON.parse(arg); } catch { return true; }
          const source = data.workOf(state.focus?.id);
          if (!exactRef(relation, data.scope()?.projectId, 'project_work_continuation') ||
              !sameRef(relation, source?.continuation?.relationRef) || relation.object_id !== source.id) return true;
          return act('ide:continue-work:' + enc(source.id), {dataset:{continuationRecord:JSON.stringify(relation)}});
        }
        case 'continue-work': {
          if (state.focus?.level !== 'work' || state.focus.id !== arg) return true;
          const originalScope = data.scope();
          if (!originalScope) return true;
          const operations = unresolvedWrites();
          const record = target?.dataset?.continuationRecord && data.workOf(arg)?.continuation?.relationRef;
          let key = operations.get('continue-work');
          if (key && continuationOwners.get(key) !== arg) { if (record) showRecordDialog(record); return true; }
          if (!key && ctx.recoverOperations && !data.isPreview() && writeScopeCurrent(originalScope)) {
            // An earlier instance may have lost its response after the durable registration.
            try {
              const inventory = await ctx.run({action:'operation-list', projectId:originalScope.projectId, storeId:originalScope.storeId, input:{workId:arg}});
              if (!writeScopeCurrent(originalScope) || state.focus?.id !== arg) return true;
              const original = list(inventory?.operations).find(row => row.action === 'continue-work' && row.workId === arg &&
                row.target?.objectType === 'project_work' && row.target.objectId === arg && row.submitted && row.ref);
              if (original) {
                key = original.ref;
                operations.set('continue-work', key);
                continuationOwners.set(key, arg);
              }
            } catch {
              if (record) showRecordDialog(record);
              else ctx.toast?.('原工作操作登记暂不可读，请重新核对。');
              return true;
            }
          }
          if (record && !key) { showRecordDialog(record); return true; }
          const acknowledgeContinuation = async (scope, original) => {
            if (!original || !writeScopeCurrent(scope) || operations.get('continue-work') !== original || continuationOwners.get(original) !== arg) return;
            await acknowledgeWrite(scope, original);
            if (operations.get('continue-work') === original) operations.delete('continue-work');
            continuationOwners.delete(original);
          };
          await openWorkContinuation(ui(), arg, async scope => {
            const original = operations.get('continue-work');
            if (!original || continuationOwners.get(original) !== arg || !writeScopeCurrent(scope)) return null;
            const receipt = await ctx.run({action:'operation-status', key:original, projectId:scope.projectId, storeId:scope.storeId, input:{}});
            if (receipt?.command !== 'workbench.continue-work' || !['committed','rejected'].includes(receipt.status)) return null;
            return {receipt, acknowledge:() => acknowledgeContinuation(scope, original)};
          }, (ref, done) => readRecordDirect(ref, (record, problem) => done(record && textOfRecord(record), problem)),
          () => acknowledgeContinuation(originalScope, operations.get('continue-work')));
          return true;
        }
        case 'end-work':
          if (arg && ctx.inlineStudioAction) return await studioAction('end:' + enc(arg));
          if (arg) handleEndWork(arg);
          return true;
        case 'formal-handoff':
          showFormalHandoff(dec(parts[2] ?? ''), parts[3], target?.dataset);
          return true;
        case 'branch-decision':
          await showBranchDecision(dec(parts[2] ?? ''), parts[3], target?.dataset);
          return true;
        case 'enable-branch-adoption':
          showEnableBranchAdoption();
          return true;
        case 'decide-impact':
          if (arg) handleDecideImpact(arg);
          return true;
        case 'review-activation':
          await reviewActivation();
          return true;
        case 'start-proposal':
          await startProjectProposal(arg);
          return true;
        case 'project-discussion':
          await openProjectDiscussion();
          return true;
        case 'workspace-discussion':
          await openProjectDiscussion(true);
          return true;
        case 'open-project-conversation':
          if (!await discussProject('', { sessionId: recentDiscoverySession() })) ctx.toast?.('请重新读取项目连接后继续对话。');
          return true;
        case 'activate-workbench':
        case 'start-discovery':
        case 'scan-workspace': {
          const scan = ctx.hostWorkspaceScan;
          const entries = workspaceEntryNames(scan);
          const checked = Array.from(shellEl()?.querySelectorAll?.('input[data-scan-entry]:checked') ?? [], input => input.value);
          const selected = checked.filter(name => !entries.length || entries.includes(name));
          await startProjectDiscovery(selected);
          return true;
        }
        case 'switch-project': {
          const match = list(ctx.hostProjects).find(project => project?.directory === arg);
          if (!match || !ctx.switchProject || await ctx.switchProject(match) === false) {
            ctx.toast?.('暂时无法切换到这个项目，请重新读取项目列表。');
          }
          return true;
        }
        case 'open-project-picker':
          ctx.openProjectPicker?.();
          return true;
        case 'open-conversation':
          if (arg) {
            const turn = Number(target?.dataset?.sourceTurn);
            state.sourceTurn = Number.isSafeInteger(turn) && turn > 0
              ? { sessionId:arg, turn, focusPending: Boolean(target?.closest?.('[data-governance-kind]')) } : null;
            focusConversation(arg, target?.dataset ?? {}, fromFinder, fromAttention, sourceLocation(target));
          }
          return true;
        case 'open-tab': {
          const key = dec(parts.slice(2).join(':'));
          const tab = personal.tabs().find(item => item.key === key);
          if (!tab) return true;
          if (tab.kind === 'work') focusWork(tab.id);
          else if (tab.kind === 'module') focusModule(tab.id);
          else if (tab.kind === 'conversation') focusConversation(tab.id);
          return true;
        }
        case 'close-tab': {
          const key = dec(parts.slice(2).join(':'));
          ensurePersonal().closeTab(key);
          ctx.render?.();
          return true;
        }
        case 'arrange-tabs': {
          state.arrangingTabs = !state.arrangingTabs;
          ctx.render?.();
          return true;
        }
        case 'undo-close-tab': {
          ensurePersonal().undoCloseTab();
          ctx.render?.();
          return true;
        }
        case 'move-tab': {
          const direction = parts[2];
          const tabKey = dec(parts.slice(3).join(':'));
          const tabs = ensurePersonal().tabs();
          const idx = tabs.findIndex(t => t.key === tabKey);
          const targetIdx = direction === 'previous' ? idx - 1 : idx + 1;
          if (idx >= 0 && targetIdx >= 0 && targetIdx < tabs.length) {
            ensurePersonal().moveTab(tabKey, tabs[targetIdx].key);
            ctx.render?.();
          }
          return true;
        }
        case 'native-session':
          if (arg && ctx.host?.openSession) {
            try { await ctx.host.openSession(arg); }
            catch { ctx.toast?.('暂时无法打开原生会话。'); }
          }
          return true;
        case 'pick-native-session':
          await openNativeSessionPickerDialog(arg);
          return true;
        case 'dock-reveal-native':
          await revealNativeSession(arg || state.selectedSessionId || ctx.currentConversationId);
          return true;
        case 'seal-package':
          if (arg) await openSealPackageDialog(arg);
          return true;
        case 'compare':
          if (arg) ensurePersonal().toggleCompare(arg);
          ctx.render?.();
          return true;
        case 'compare-clear':
          ensurePersonal().clearCompare();
          ctx.render?.();
          return true;
        case 'work-tab': {
          const [workId, tab] = splitWorkValue(parts);
          if (workId) focusWork(workId, tab || 'overview');
          return true;
        }
        case 'work-receipt': {
          const { work } = scopeParts();
          const attemptId = dec(parts[4] ?? '');
          if (!work || state.focus.attemptId && state.focus.attemptId !== attemptId) return true;
          const receiptId = dec(parts[2] ?? '');
          const revision = dec(parts[3] ?? '');
          const vm = buildWorkVm(ui(), work.id);
          const projectId = data.scope()?.projectId;
          const refs = list(vm?.track.strategies).flatMap(lane => lane.attempts
            .filter(attempt => attempt.id === attemptId).flatMap(attempt => attempt.receipts.map(receipt => receipt.ref)))
            .filter(ref => exactRef(ref, projectId) && ref.object_id === receiptId && ref.revision_id === revision);
          if (refs.length === 1) showRecordDialog(refs[0]);
          else ctx.toast?.('当前工作无法核对这份检查回执。');
          return true;
        }
        case 'read-record': {
          const raw = parts.slice(2).join(':');
          try {
            const ref = JSON.parse(dec(raw));
            showRecordDialog(ref);
          } catch { ctx.toast?.('精确引用无法解析。'); }
          return true;
        }
        case 'open-requirement': {
          const ref = data.requirement()?.ref;
          if (target?.dataset?.canvasRevision !== undefined) {
            const shown = JSON.parse(target.dataset.canvasRef ?? 'null');
            if (data.readState().stale || !sameRef(shown, ref) || !exactRef(ref, data.scope()?.projectId)) {
              ctx.toast?.('项目依据已变化，请刷新后查看当前版本。');
              return true;
            }
          }
          if (ref) showRecordDialog(ref);
          return true;
        }
        case 'handoff':
          if (arg) showHandoffDialog(arg);
          return true;
        case 'copy-handoff': {
          const work = data.workOf(arg);
          if (work) void copyText(handoffPayload(work));
          return true;
        }
        case 'start-work':
          showNewWorkDialog(arg || '');
          return true;
        case 'compare-clauses':
        case 'compare-work': {
          openOntology('versions', data.workOf(arg)?.moduleId ?? scopeParts().moduleId, arg);
          return true;
        }
        default:
          return false;
      }
    } catch (error) {
      state.error = error?.message ?? String(error);
      ctx.toast?.('动作没有完成：' + (state.error ?? '未知原因'));
      ctx.render?.();
      return true;
    }
  }

  function splitWorkValue(parts) {
    const raw = parts.slice(2).join(':');
    if (data.workOf(dec(raw))) return [dec(raw), ''];
    const section = /[~:](overview|conversations|execution|versions|basis|results)$/.exec(raw);
    return section ? [dec(raw.slice(0, section.index)), section[1]] : [dec(raw), ''];
  }

  async function studioAction(rest, trigger) {
    const segments = rest.split(':');
    const name = segments[0];
    const arg = segments.slice(1).join(':');
    if (INLINE_STUDIO_ACTIONS.has(name) && ctx.inlineStudioAction) {
      const scope = data.scope();
      const scene = editorSceneKey();
      const focus = state.focus;
      const sessionId = state.surface === 'conversations' ? state.selectedSessionId : null;
      const current = () => !state.legacyView && focus === state.focus && scene === editorSceneKey() &&
        (!scope || scope.projectId === data.scope()?.projectId && scope.storeId === data.scope()?.storeId);
      const proposalSource = name === 'module-proposal' && proposalTarget() ? {
        sessionId, moduleId: scopeParts().moduleId, items: readProposalSources(),
        captureFocus: () => captureModuleReviewFocus(shellEl(), sessionId,
          trigger?.dataset?.action === 'module-ide:ide:studio:' + rest ? trigger.dataset.action : null, current),
        currentMessage: item => current() && proposalTarget()?.sessionId === sessionId &&
          readProposalSources().some(candidate => candidate.id === item.id && candidate.message.role === item.message.role &&
            candidate.message.text === item.message.text),
      } : null;
      return ctx.inlineStudioAction(rest, { current, sessionId, proposalSource, onBound: (workId, sessionId) => {
        if (!current()) return;
        data.invalidate();
        if (data.sessionIndex().some(row => row.sessionId === sessionId)) {
          focusConversation(sessionId, { workId, moduleId: data.workOf(workId)?.moduleId });
        } else {
          ctx.toast?.('对话已绑定。刷新模块后可从对话树打开。');
          ctx.render?.();
        }
      } });
    }
    const workId = ['conversation-new', 'confirm'].includes(name) ? dec(segments[1] ?? '') : null;
    const moduleId = name === 'edit-module' ? dec(arg) : null;
    if (workId) {
      const route = { kind: 'work', id: workId, tab: name === 'conversation-new' ? 'records' : 'results' };
      if (name === 'conversation-new') {
        if (!ui().ctx.canCreateConversation) {
          ctx.toast?.('当前连接未开放工作对话预留与绑定。');
          return true;
        }
      }
      ctx.studioAction?.(`project-studio:${name}:${enc(workId)}${segments[2] ? ':' + segments[2] : ''}`, route);
      return true;
    }
    if (moduleId) {
      if (!capability('patch-business-module') || !ctx.readDirectory) {
        ctx.toast?.('当前连接未开放模块增量编辑。');
        return true;
      }
      ctx.studioAction?.(`project-studio:${name}:${enc(moduleId)}`, { kind: 'module', id: moduleId, tab: 'overview' });
      return true;
    }
    ctx.studioAction?.(`project-studio:${name}${arg ? ':' + arg : ''}`, null);
    return true;
  }

  function showFormalHandoff(workId, choice, selection) {
    const work = data.workOf(workId);
    if (!work) { ctx.toast?.('当前工作暂不可读。'); return; }
    const step = {
      adopt: ['核对并采用方案', '采用方案需要具备工作决策权限，并核对已通过验证的候选。可复制当前依据，交给项目负责人确认。'],
      retry: ['准备重新验证', '可复制前次尝试的依据，在此工作的正式任务对话内，用协作工具准备同一策略的独立执行目录、冻结表单并建立待派发分支。'],
      continue: ['回到对话继续讨论', '这项正式执行仍有固定记录。可在当前对话继续讨论，并把未完成事项写入交接。'],
    }[choice];
    const [title, detail] = step ?? ['交接方案核对', '当前连接暂时无法处置此方案。可以复制当前依据和证据。'];
    const handoff = [handoffPayload(work), title,
      WORKBENCH_ID.test(selection?.branchId ?? '') ? '分支 ' + selection.branchId : '',
      WORKBENCH_ID.test(selection?.attemptId ?? '') ? '尝试 ' + selection.attemptId : ''].filter(Boolean).join('\n');
    ctx.dialog?.(title, `<div class="ide-dialog"><p>${escape(detail)}</p>
      <label class="ide-field"><span>交接摘要</span><textarea readonly rows="8">${escape(handoff)}</textarea></label>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>复制交接摘要</button></div>
      </div>`, () => copyText(handoff));
  }

  async function showBranchDecision(workId, kind, selection) {
    const action = branchDecisionActions[kind];
    if (!Object.hasOwn(branchDecisionActions, kind) || !ctx.inlineBranchDecision || state.legacyView ||
        state.surface !== 'conversations' || !state.selectedSessionId) return;
    const sessionId = state.selectedSessionId;
    const scene = resolveConversationScene(ui(), sessionId, state.focus);
    const work = scene?.work;
    if (!work || work.id !== workId || !canReadBranchDecisions(ui(), work, sessionId)) return;
    const { strategies } = buildWorkVm(ui(), workId, { objectKey:'conversation:' + sessionId }).track;
    const lane = strategies.find(item => item.id === selection?.branchId);
    const attempt = lane?.attempts.find(item => item.id === selection?.attemptId && (!scene.attemptId || item.id === scene.attemptId));
    if (!attempt) return;
    const dataScope = data.scope();
    const focus = state.focus;
    const current = () => state.focus === focus && !state.legacyView && state.surface === 'conversations' &&
      state.selectedSessionId === sessionId && Boolean(dataScope && writeScopeCurrent(dataScope));
    const recovery = ctx.branchDecisionRecovery?.(workId, sessionId, attempt.id) ?? [];
    const row = scopedBranchDecision(data.branchDecisions(workId, sessionId), work, lane, attempt);
    if (!recovery.includes(action) && (!capability(action) || !decisionChoices(row, kind).length || data.readState().stale)) {
      showFormalHandoff(workId, kind, selection);
      return;
    }
    const scope = { workBindingRef:work.formalBinding?.ref, workId, conversationId:sessionId, branchId:lane.id, attemptId:attempt.id };
    await ctx.inlineBranchDecision({ action, ...scope, current,
      verify: async (receipt, input) => {
        if (!current()) return false;
        const checked = await verifyBranchDecision(data, kind, scope, receipt, input);
        if (checked && current()) data.invalidate();
        return current() ? checked : null;
      },
      open: submit => openBranchDecisionDialog(ctx, data, { kind, work, lane, attempt, tracks:strategies,
        session:scene.session, current, row }, submit),
    });
  }

  function showEnableBranchAdoption() {
    if (state.legacyView || state.surface !== 'conversations' || !state.selectedSessionId ||
        !canEnableBranchAdoption(ui())) return;
    const scope = data.scope();
    const focus = state.focus;
    const scene = editorSceneKey();
    const current = () => scope && writeScopeCurrent(scope) && state.focus === focus &&
      !state.legacyView && state.surface === 'conversations' && editorSceneKey() === scene;
    let submitted = false;
    let busy = false;
    ctx.dialog?.('启用本项目的人工采用', `<div class="ide-dialog">
      <p>启用后，项目管理会话和具有相应工作权限的在任成员，可以在对应工作对话中确认通过验证的候选。</p>
      <p data-ide-error role="status"></p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>确认启用</button></div>
    </div>`, async panel => {
      if (busy || !current() || panel.isConnected === false) return;
      const status = panel.querySelector('[data-ide-error]');
      const apply = panel.querySelector('[data-dialog-apply]');
      busy = apply.disabled = true;
      try {
        if (!submitted) {
          if (!canEnableBranchAdoption(ui())) return;
          submitted = true;
          status.textContent = '正在更新项目权限…';
          await ctx.enableBranchAdoption();
        }
        if (!current()) return;
        data.invalidate();
        await ctx.refresh?.();
        if (!current()) return;
        if (capability(branchDecisionActions.adopt)) {
          ctx.closeDialog?.(panel);
          ctx.toast?.('已启用人工采用。可在方案分支内核对并采用候选。');
        } else {
          status.textContent = '权限更新待核对。请重新读取项目权限。';
        }
      } catch (error) {
        if (current()) status.textContent = [401, 403].includes(error?.status) ? '当前会话没有更改项目权限的授权。' :
          '暂未核对到权限更新结果。可以重新读取项目权限。';
      } finally {
        busy = false;
        if (panel.isConnected !== false && current()) {
          apply.disabled = false;
          if (submitted) apply.textContent = '重新读取权限';
        }
      }
    });
  }

  function syncMotion() {
    const container = ctx.container;
    if (container?.setAttribute) container.setAttribute('data-motion', state.motionOff ? 'off' : 'on');
    ctx.setMotionEnabled?.(!state.motionOff);
  }

  const inProductScene = () => !state.legacyView && ['overview', 'modules'].includes(state.surface) &&
    state.focus.level === 'project';

  function openProductDraft(mode, id) {
    if (!inProductScene() || state.homeProductDraft) return;
    const scene = ui();
    const model = productProgressState(scene);
    const object = model.objects.find(node => node.id === id);
    if (!model.canEdit || !homeMapShowsProduct(scene, model) || (mode === 'status' && !object)) return;
    state.homeProductDraft = {
      mode, id: object?.id ?? 'object-' + crypto.randomUUID(), title: object?.title ?? '',
      status: object?.status ?? '', kind: '', description: '', dependsOn: [],
      expectedRef: model.architecture?.ref ?? null, expectedRequirementRef: model.requirementRef,
    };
    ensurePersonal().update(value => { value.homeMapView = 'progress'; });
    state.homeProductNotice = null;
    ctx.render?.();
    ctx.focus?.(`[data-product-field="${mode === 'create' ? 'title' : 'status'}"]`, 'nearest');
  }

  function rebaseProductDraft() {
    const draft = state.homeProductDraft;
    if (!inProductScene() || !draft || draft.submitting) return;
    const model = productProgressState(ui());
    if (!model.canEdit || !productDraftConflict(draft, model) ||
        (draft.mode === 'status' && !model.objects.some(object => object.id === draft.id))) return;
    draft.expectedRef = model.architecture?.ref ?? null;
    draft.expectedRequirementRef = model.requirementRef;
    draft.dependsOn = draft.dependsOn.filter(id => model.objects.some(object => object.id === id));
    draft.error = null;
    draft.conflict = false;
    ctx.render?.();
    ctx.focus?.('[data-product-field="status"]', 'nearest');
  }

  async function submitProduct(event) {
    event.preventDefault();
    const draft = state.homeProductDraft;
    const originalScope = data.scope();
    if (!inProductScene() || !draft || draft.submitting || draft.conflict || !originalScope || !event.target?.reportValidity?.()) return;
    const model = productProgressState(ui());
    if (!model.canEdit || productDraftConflict(draft, model)) return;
    const owner = personal;
    const current = () => personal === owner && inProductScene() && state.homeProductDraft === draft &&
      owner.get().homeMapView === 'progress' && writeScopeCurrent(originalScope);
    draft.submitting = true;
    draft.error = null;
    ctx.render?.();
    try {
      const result = await ctx.saveHomeProduct?.(draft, current);
      if (state.homeProductDraft !== draft) return;
      if (result?.receipt || result?.unchanged) {
        const key = JSON.stringify(['object', draft.id]);
        owner.update(value => { value.homeProductNode = key; });
        state.homeProductDraft = null;
        state.homeProductNotice = result.unchanged ? '状态与当前版本一致。' :
          draft.mode === 'create' ? '产品对象已登记。' : '状态已保存。';
        state.homeProductFocus = key;
      } else {
        draft.error = result?.error ?? '未取得保存回执，请核对当前项目记录。';
        draft.conflict = result?.conflict === true;
      }
    } catch {
      if (state.homeProductDraft === draft) draft.error = '未取得保存回执，请核对当前项目记录。';
    } finally {
      draft.submitting = false;
      ctx.render?.();
      if (current() && draft.error) ctx.focus?.('[data-ide-product-form] [role="alert"]', 'nearest');
    }
  }

  function input(event) {
    const field = event.target;
    if (!field?.dataset) return false;
    if (field.dataset.productField || field.dataset.productDependency !== undefined) {
      const draft = state.homeProductDraft;
      if (!draft || draft.submitting || !inProductScene()) return true;
      const key = field.dataset.productField;
      if (['title', 'kind', 'status', 'description'].includes(key)) draft[key] = field.value;
      else draft.dependsOn = field.checked ? [...new Set([...draft.dependsOn, field.value])] :
        draft.dependsOn.filter(id => id !== field.value);
      captureCurrentObjectState(event);
      return true;
    }
    if (field.dataset.ideNote || field.dataset.ideDraft || field.dataset.ideSessionLabel) {
      captureCurrentObjectState(event);
      return false;
    }
    return false;
  }

  // ---------------------------------------------------------------------
  // Frame Integration & Exact Focus/Scroll/Selection Restoration
  // ---------------------------------------------------------------------

  async function loadDialoguePage() {
    if (!ctx.readWorkSources || !data.scope()) return;
    const sessionId = state.dockSessionId;
    const page = state.dialoguePage ??= {items:[],nextCursor:null,status:'idle',seen:new Set(), current:captureReadScope()};
    if (page.status === 'loading' || (page.status === 'ready' && !page.nextCursor)) return;
    const cursor = page.nextCursor;
    page.status = 'loading';
    try {
      const result = await ctx.readWorkSources(cursor);
      if (state.dialoguePage !== page || !page.current()) return;
      if (!Array.isArray(result?.items)) throw new Error('会话历史暂不可读');
      page.items.push(...result.items.filter(item => item?.sessionId === sessionId));
      page.seen.add(cursor);
      page.nextCursor = page.seen.has(result.nextCursor) ? null : result.nextCursor;
      page.status = 'ready';
    } catch (error) {
      if (page.current()) {
        page.status = 'error';
        page.error = [401,403].includes(error?.status) ? '当前会话无查看权限，请核对授权后重新读取。' : '连接中断或读取超时，已有草稿已保留，请重新读取。';
      }
    }
    if (state.dialoguePage === page && page.current()) ctx.render?.();
  }

  function afterRender() {
    ensureShellPersistenceListeners();
    invalidateFindDialog?.();
    syncMotion();
    const product = shellEl()?.querySelector?.('.studio-product');
    const canvas = product?.querySelector?.('.ide-dynamic-bg') ?? null;
    if (canvas !== backgroundCanvas) {
      background?.destroy();
      backgroundCanvas = canvas;
      background = canvas ? createDynamicBackground(canvas, { intensity: 0.04, surface: product, ambient: product.classList.contains('desk-product') }) : null;
    }
    const viewKey = canvas && currentObjectKey();
    if (backgroundView !== viewKey) background?.pulse();
    backgroundView = viewKey;
    const host = shellEl();
    announceAttention();
    void resumeHomeDiscussion(host).catch(() => {});
    const plate = host?.querySelector?.('.desk-first-plate') ?? null;
    if (plate !== currentPlate) bindPlate(plate);
    if (host?.querySelector?.('.ide-app[data-ide-error]')) {
      isRendering = false;
      phaseApprovals.close();
      embeddedConversation.stop();
      return;
    }

    // Restore per-object keyboard focus, exact selection range, and scrollTop!
    const objKey = currentObjectKey();
    const objectChanged = objKey !== lastRenderedObjectKey;
    lastRenderedObjectKey = objKey;
    if (objectChanged && host) {
      enterView(host.querySelector('.desk-field'), { focus:false, duration:170 });
    }
    const savedObj = ensurePersonal().objectState(objKey);
    const main = shellEl()?.querySelector?.('.studio-main');

    const wantFocusRestore = !attentionFocus && Boolean(state.shouldRestoreFocus || (!objectChanged && state.restoredEditorFocus));
    state.restoredEditorFocus = false;
    const focusKey = savedObj.focusKey;
    if (focusKey) {
      const field = shellEl()?.querySelector?.(`[data-ide-focus-key="${cssEscape(focusKey)}"]`);
      if (field && !nativeReplyIsComposing(field)) {
        try {
          if (wantFocusRestore) field.focus({ preventScroll: true });
          if (state.shouldRestoreFocus && objectChanged) field.classList?.add('desk-focus-return');
          if (Array.isArray(savedObj.selection) && typeof field.setSelectionRange === 'function') {
            const maxLen = String(field.value ?? '').length;
            const start = Math.min(savedObj.selection[0], maxLen);
            const end = Math.min(savedObj.selection[1], maxLen);
            const dir = savedObj.selection[2] || 'none';
            field.setSelectionRange(start, end, dir);
          }
          if (Number.isFinite(savedObj.fieldScroll)) {
            field.scrollTop = savedObj.fieldScroll;
          }
          state.restoredEditorFocus = wantFocusRestore;
        } catch { /* focus restore best effort */ }
      }
    }
    if (main) {
      suppressScrollCaptureUntil = Date.now() + 120;
      if ((wantFocusRestore || !objectChanged) && Number.isFinite(savedObj.scrollTop)) {
        main.scrollTop = savedObj.scrollTop;
      } else if (objectChanged) {
        main.scrollTop = Number.isFinite(savedObj.scrollTop) && state.shouldRestoreFocus ? savedObj.scrollTop : 0;
      }
    }
    if (savedObj.scrollRegions) {
      for (const region of shellEl()?.querySelectorAll?.('[data-ide-scroll]') ?? []) {
        const pos = savedObj.scrollRegions[region.dataset.ideScroll];
        if (Number.isFinite(pos)) region.scrollTop = pos;
      }
    }
    state.shouldRestoreFocus = false;
    isRendering = false;
    if (attentionFocus && !wantFocusRestore && !host?.querySelector?.('.dialog')) {
      ctx.focus?.([`${attentionControl}[data-action="${cssEscape(attentionFocus)}"]`, '[data-ide-attention-toggle]']);
    }
    attentionFocus = null;

    const dock = !state.legacyView ? host?.querySelector?.('.desk-dock') : null;
    embeddedConversation.sync(dock?.querySelector?.('slot[data-native-embed-key]'), state.nativeTarget);
    if (state.returnDockPickerFocus) {
      state.returnDockPickerFocus = false;
      host?.querySelector?.('[data-dock-session] > summary')?.focus({ preventScroll:true });
    }
    if (!state.legacyView && shellEl()) {
      projectImport.sync();
      const surfaceUi = ui();
      const hostRoot = shellEl();
      bindDesktop(surfaceUi, hostRoot, act);
      const source = state.sourceTurn;
      if (source && source.sessionId === state.dockSessionId && (!source.revealed || source.focusedBeforeRender)) {
        const row = dock?.querySelector?.('[data-history-turn="' + source.turn + '"]');
        if (row) {
          if (!source.revealed) row.scrollIntoView?.({block:'nearest'});
          if ((source.focusPending || source.focusedBeforeRender) && ctx.isHostVisible?.() !== false) {
            row.tabIndex = -1;
            row.focus({ preventScroll: true });
            state.restoredEditorFocus = true;
          }
          source.focusPending = source.focusedBeforeRender = false;
          source.revealed = true;
        } else if (!state.dialoguePage && ctx.readWorkSources) void loadDialoguePage();
      }
      if (!dock?.hasAttribute?.('data-native-dock')) {
        nativeConversation.stop();
        if (!state.dialoguePage && dock && state.dockSessionId && ctx.readWorkSources) void loadDialoguePage();
      }
      if (state.followNativeHistory) {
        const followCurrent = state.followNativeHistory === state.nativeTarget?.key;
        state.followNativeHistory = false;
        const history = dock?.querySelector?.('[data-native-history-status="ready"]');
        if (followCurrent && history) history.scrollTop = history.scrollHeight;
      }
      for (const bind of [bindMap, bindConversations, bindExecution, bindGovernance, bindWork]) {
        try { bind?.(surfaceUi, hostRoot); } catch { /* independent surfaces may be absent */ }
      }
      if (state.homeProductFocus && inProductScene() &&
          ctx.focus?.(`[data-product-detail-key="${cssEscape(state.homeProductFocus)}"]`, 'nearest')) state.homeProductFocus = null;
      focusSkillObservation(hostRoot);
      if (state.pendingReference && revealCanvasReference(hostRoot, state.pendingReference)) state.pendingReference = null;
      if (pendingPortalControl && ctx.isHostVisible?.() !== false) {
        const { selector, region, index, businessScope, requirementRef } = pendingPortalControl;
        pendingPortalControl = null;
        const matches = hostRoot.querySelectorAll(selector);
        const businessCurrent = businessScope && businessScope === businessReturnScope();
        const sameBasis = !requirementRef || sameRef(requirementRef, data.requirement()?.ref);
        const button = businessScope && (!businessCurrent || !sameBasis || matches.length !== 1) ? null : matches[index];
        if (button) {
          const containingElement = button.matches('summary') ? button.parentElement?.parentElement : button;
          for (let parent = containingElement?.closest('details'); parent; parent = parent.parentElement?.closest('details')) parent.open = true;
          button.focus({ preventScroll: true });
          button.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
          state.restoredEditorFocus = true;
        } else if (businessCurrent) {
          const section = hostRoot.querySelector(region) ?? hostRoot.querySelector('.studio-main');
          if (section) {
            section.tabIndex = -1;
            section.focus({ preventScroll: true });
            state.restoredEditorFocus = true;
          }
        }
      }
    }
    const phaseScene = phaseApprovalScene();
    phaseApprovals.sync(pendingDeliveryApproval(data, phaseScene?.work), phaseSceneKey(phaseScene), { prompt: Boolean(phaseScene?.session) });
    if (host && ctx.isHostVisible?.() !== false) restoreProjectMenu(host, projectMenuPosition);
    projectMenuPosition = null;
  }

  function cssEscape(value) {
    if (globalThis.CSS?.escape) return CSS.escape(String(value));
    return String(value).replace(/["\\]/g, '\\$&');
  }

  return {
    view,
    act,
    input,
    submitProduct,
    readAttention: () => readAttention(true),
    captureFocus: captureCurrentObjectState,
    prepareFileReturn,
    fileVisibilityChanged,
    afterRender,
    location,
    restoreLocation,
    isBusinessOriginCurrent: route => Boolean(route?.returnControl?.businessScope &&
      route.returnControl.businessScope === businessReturnScope()),
    rememberScene,
    restoreHomeWork,
    resumeScene,
    hasRetainedReply,
    canDiscussProject,
    discussProject,
    didRestoreEditorFocus: () => Boolean(state.restoredEditorFocus || activeElementInShell()?.matches?.(skillObservationTarget)),
    suspendNativeConversations() {
      nativeConversation.stop();
      embeddedConversation.stop();
    },
    reset() {
      moduleRecordCache.clear();
      evidenceScene = moduleReader = null;
      projectImport.reset();
      state.sceneOrigin = state.sourceReturn = pendingPortalControl = fileReturn = null;
      state.maintenanceFocus = state.maintenanceDocument = null;
      nativeConversation.stop();
      embeddedConversation.stop();
      phaseApprovals.close();
      resetAttention();
      data.reset();
      restoredSurface = false;
      state.legacyView = null;
      state.focus = { level: 'project' };
      state.surface = 'overview';
      state.selectedSessionId = null;
      state.execModuleFilter = null;
      state.execWorkId = null;
      state.versionWorkId = null;
      state.homeProductDraft = state.homeProductNotice = state.homeProductFocus = null;
      state.homeProductAuto = false;
      state.shouldRestoreFocus = false;
      state.restoredEditorFocus = false;
      ensurePersonal();
    },
    dispose() {
      moduleRecordCache.clear();
      evidenceScene = moduleReader = null;
      projectImport.reset();
      state.maintenanceFocus = state.maintenanceDocument = null;
      nativeConversation.stop();
      embeddedConversation.stop();
      phaseApprovals.close();
      resetAttention();
      browserWindow?.removeEventListener('pagehide', flushPersonal);
      browserWindow?.removeEventListener('xiaobai:mascot-pref-changed', syncMascotControls);
      bindPlate(null);
      imageTickets.plate++;
      imageTickets.mascot++;
      try { background?.destroy?.(); } catch { /* best effort */ }
      background = null;
      backgroundCanvas = null;
      try { flushPersonal(); } catch { /* best effort */ }
    },
    surfaces: SURFACES,
    personal: () => personal,
    state,
    data,
  };
}
