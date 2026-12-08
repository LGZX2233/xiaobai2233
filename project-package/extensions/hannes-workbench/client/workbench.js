import { GROUPS, LABELS, STATES, ROLES, STAGES, SAMPLE, QUERY_BY_VIEW } from './data.js';
import { createProjectManager } from './project-manager.js';
import { createWorkspaceUI } from './workspace-ui.js';
import { gateTool, stoppingDecision } from './policy.js';
import { PREVIEW_PROJECTS, projectList, explorerBreadcrumbs, explorerContent } from './explorer.js';
import { createReadRefresher } from './refresh.js';
import { createLifecycleUI } from './lifecycle-ui.js';
import { wsHTML } from './workspace-ui.js';
import { currentBasisView, executionEvidenceView, hostProjectIdentity, hostResultSection, managedImpactKey,
  projectWorkbenchActivity, projectWorkbenchRelations, projectWorkbenchLearning, learningObservationSession, learningPageMatchesScope,
  projectWorkbenchCollaboration } from './cognitive-views.js';
import { createProjectStudio } from './project-studio.js';
import { createModuleIde } from './module-ide/index.js';
import { cleanBusinessTitle } from './module-ide/vm.js';
import { APPEARANCE_PRESETS, openAppearanceImport, paintAppearancePack, parseAppearancePack } from './module-ide/appearance-pack.js';
import { fromEmbeddedConversation, replaceWorkbenchMarkup } from './module-ide/native-conversation.js';
import { modulePath } from './project-module-directory.js';
import { issueSession, projectIssuesView } from './project-issues.js';
import { resolveCapability, renderGateBlock, capabilityReport } from './capabilities.js';
import { deriveNextAction, deriveInbox } from './next-action.js';
import { renderBoard, renderTaskList, renderCapabilityPanel } from './inbox-board.js';
import { createRecordsUI } from './project-records.js';
import { createParticleField } from './ui/particles.js';
import { renderPulse } from './pulse.js';
import { createPulseFactsReader } from './pulse-facts.js';
import { createActivityInbox, renderActivityInbox } from './activity-inbox.js';
import { createCommandPalette } from './palette.js';
import { exactWorkflowTaskRef } from './workspace-workflow.js';
import { EVENTS_PAGE_SIZE, eventsPageCursor } from './views/events.js';
import { mountWhale, pendingWhaleSync, whaleWorkspaceStatus } from './mascot/whale.js';

function projectShellLayout(width, height) {
  const gutter = width >= 1200 ? 40 : width >= 720 ? 24 : 16;
  return { compactAuxiliary: width - gutter * 2 < 1040 || height < 560 };
}

// One-line stroke icons keep the shell and the command palette on the same
// visual language without loading an icon font.
const ICONS = {
  search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  moon:'<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  theme:'<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none"/>',
  refresh:'<path d="M20 11a8 8 0 1 0-2.3 6.4"/><path d="M20 4v7h-7"/>',
  close:'<path d="m6 6 12 12M18 6 6 18"/>',
  density:'<path d="M4 6h16M4 12h16M4 18h10"/>',
  pulse:'<path d="M3 12h4l2.5-6 4 12L16 12h5"/>',
  board:'<rect x="3" y="4" width="7" height="16" rx="1.5"/><rect x="14" y="4" width="7" height="10" rx="1.5"/>',
  tasks:'<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  overview:'<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  records:'<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M10 12h5M10 16h5"/>',
  modules:'<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  check:'<circle cx="12" cy="12" r="8"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  history:'<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  conversations:'<path d="M4 5h16v10H9l-5 4z"/>',
  send:'<path d="M5 12h14M13 6l6 6-6 6"/>',
  play:'<path d="M8 5l11 7-11 7z"/>',
  compare:'<path d="M4 7h6M4 17h6M14 12h6"/><circle cx="10" cy="7" r="1.4"/><circle cx="10" cy="17" r="1.4"/><circle cx="14" cy="12" r="1.4"/>',
  shield:'<path d="M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6z"/><path d="m9 12 2 2 4-4"/>',
  ledger:'<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/>',
  events:'<circle cx="6" cy="6" r="1.5"/><circle cx="6" cy="18" r="1.5"/><circle cx="18" cy="12" r="1.5"/><path d="M7.5 6H14a4 4 0 0 1 0 8h-3"/>',
  trace:'<path d="M5 5h4v4H5zM15 15h4v4h-4z"/><path d="M9 7h4a4 4 0 0 1 4 4v4"/>',
  archive:'<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v11h14V9"/><path d="M10 13h4"/>',
  recovery:'<path d="M4 11a8 8 0 1 1 2 7"/><path d="M4 4v7h7"/>',
  book:'<path d="M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M8 4v13"/>',
  skill:'<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/>',
  knowledge:'<path d="M9 18h6M10 21h4"/><path d="M8 14a6 6 0 1 1 8 0c-.8.7-1 1.3-1 2H9c0-.7-.2-1.3-1-2z"/>',
  error:'<path d="M12 3 2 20h20z"/><path d="M12 9v5M12 17h.01"/>',
  chat:'<path d="M4 5h16v10H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  cap:'<path d="M9 7V3M15 7V3"/><rect x="5" y="7" width="14" height="8" rx="3"/><path d="M12 15v5"/>',
  projects:'<path d="M4 6h6l2 2h8v11H4z"/>',
  arrow:'<path d="M5 12h14M13 6l6 6-6 6"/>',
};
const svgIcon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name] ?? ICONS.arrow}</svg>`;

const esc = value => String(value ?? '—').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const badge = value => `<span class="tag ${['passed','completed','applied','ready','approved','current'].includes(value)?'good':['failed','rejected','stale'].includes(value)?'bad':['unknown','pending','incomplete','cancel_pending','superseded'].includes(value)?'warn':''}">${esc(STATES[value]??value)}</span>`;
const btn = (label, action, extra='') => `<button type="button" data-action="${action}" ${extra}>${label}</button>`;
const facts = entries => `<dl class="facts">${entries.map(([k,v])=>`<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
const tabs = (items,selected,action) => `<div class="segmented" role="tablist">${items.map(([id,label])=>`<button type="button" role="tab" aria-selected="${selected===id}" data-action="${action}:${id}">${label}</button>`).join('')}</div>`;
const table = (heads,rows) => `<div class="table-wrap"><table><thead><tr>${heads.map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const empty = (title,detail,action='') => `<div class="empty"><h2>${title}</h2><p>${detail}</p>${action}</div>`;
const pill = (text,action,active=false) => btn(text,action,`class="${active?'active':''}"`);
const refKey = ref => `${ref.project_id}/${ref.object_type}/${ref.object_id}@${ref.revision_id}`;
const hostActivityText = new Map([
  ['running','当前会话正在处理请求'],
  ['approval','等待审批，请在当前对话中处理。'],
  ['question','等待回答，请在当前对话中处理。'],
  ['plan-review','等待审阅方案，请在当前对话中处理。'],
  ['waiting','等待你在当前对话中处理请求。'],
]);

export function consumeRestoredVersionOrigin(stack, origin, restored) {
  const top = stack.at(-1);
  if (!origin?.scope || origin.surface !== 'conversations' || top?.view !== origin.surface ||
      top.ideRoute !== origin || top.fromFinder || top.fromAttention ||
      restored?.surface !== origin.surface || restored.scope !== origin.scope || restored.sessionId !== origin.sessionId ||
      !['level', 'id', 'moduleId', 'workId', 'attemptId'].every(key => restored.focus?.[key] === origin.focus?.[key])) return false;
  stack.pop();
  return true;
}

// Older hosts already return this project's directory, but cannot identify registry bytes or source locations.
export function adaptRegisteredWorkspace(snapshot) {
  const data = snapshot?.data;
  const previous = data?.maintenanceArchitecture;
  if (!data || data.projectArchitecture !== undefined || typeof previous?.version !== 'string' ||
      !Array.isArray(previous.nodes) || !previous.nodes.length) return snapshot;
  return { ...snapshot, data: { ...data, projectArchitecture: {
    schema: 'project-architecture/1', version: previous.version, nodes: previous.nodes, source: null,
  } } };
}

export function mountWorkbench(anchor, options={}) {
  const container = document.createElement('div');
  anchor.append(container);
  const root = container.attachShadow({mode:'open'});
  const workspaceCss=document.createElement('link');workspaceCss.rel='stylesheet';workspaceCss.href=new URL('./workspace.css',import.meta.url).href;
  const taskCss=document.createElement('link');taskCss.rel='stylesheet';taskCss.href=new URL('./workspace-task.css',import.meta.url).href;
  const cognitiveCss=document.createElement('link');cognitiveCss.rel='stylesheet';cognitiveCss.href=new URL('./cognitive.css',import.meta.url).href;
  const css = document.createElement('link'); css.rel='stylesheet'; css.href=new URL('./style.css',import.meta.url).href;
  const visualCss = document.createElement('link'); visualCss.rel='stylesheet'; visualCss.href=new URL('./visual-refresh.css',import.meta.url).href;
  const boardCss = document.createElement('link'); boardCss.rel='stylesheet'; boardCss.href=new URL('./board.css',import.meta.url).href;
  const polishCss = document.createElement('link'); polishCss.rel='stylesheet'; polishCss.href=new URL('./polish.css',import.meta.url).href;
  const pulseCss = document.createElement('link'); pulseCss.rel='stylesheet'; pulseCss.href=new URL('./pulse.css',import.meta.url).href;
  root.append(css,workspaceCss,taskCss,cognitiveCss,visualCss,boardCss,polishCss,pulseCss);
  if (options.contained) {
    const paneCss = document.createElement('link');
    paneCss.rel = 'stylesheet';
    paneCss.href = new URL('./pane.css', import.meta.url).href;
    root.append(paneCss);
  }
  const shell = document.createElement('section');
  shell.className = options.contained ? 'pane-host' : options.preview ? 'preview' : '';
  root.append(shell);
  const projectWorkbench = Boolean(options.contained && options.projectWorkbench &&
    (options.hostResultPage || options.createNativeConversation));
  container.toggleAttribute('data-project-workbench', projectWorkbench);
  const whaleDock = projectWorkbench && options.whale ? document.createElement('div') : null;
  if (whaleDock) {
    whaleDock.setAttribute('data-workbench-whale-dock', '');
    root.append(whaleDock);
  }
  const hasResultHome = projectWorkbench || Boolean(options.contained && options.hostResultPage && options.initialView === 'host-results');
  const particles = options.contained ? null : createParticleField(container);
  shell.classList.toggle('studio-shell',projectWorkbench);
  if (projectWorkbench) {
    for (const file of [
      new URL('./project-studio.css', import.meta.url),
      new URL('./project-module-home.css', import.meta.url),
      new URL('./project-module-directory.css', import.meta.url),
      new URL('./project-relations-view.css', import.meta.url),
      new URL('./project-workface.css', import.meta.url),
      new URL('./project-execution-desk.css', import.meta.url),
      new URL('./project-knowledge.css', import.meta.url),
      new URL('./project-document-reader.css', import.meta.url),
      new URL('./workbench-shell.css', import.meta.url),
      new URL('./project-brief.css', import.meta.url),
      new URL('./project-shell.css', import.meta.url),
      new URL('./module-ide/visual.css', import.meta.url),
      new URL('./module-ide/ide.css', import.meta.url),
      new URL('./module-ide/frame.css', import.meta.url),
      new URL('./module-ide/components.css', import.meta.url),
      new URL('./module-ide/map.css', import.meta.url),
      new URL('./module-ide/conversations.css', import.meta.url),
      new URL('./module-ide/execution.css', import.meta.url),
      new URL('./module-ide/versions.css', import.meta.url),
      new URL('./module-ide/desktop.css', import.meta.url),
      new URL('./module-ide/project-import.css', import.meta.url),
    ]) {
      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = file.href;
      root.insertBefore(style, shell);
    }
  }
  const designCss = document.createElement('link');
  designCss.rel = 'stylesheet';
  designCss.href = new URL('./workbench-design.css', import.meta.url).href;
  root.insertBefore(designCss, shell);
  const whenStylesReady = options.contained ? Promise.all([...root.querySelectorAll('link[rel="stylesheet"]')]
    .map(link => new Promise(resolve => {
      link.addEventListener('load', () => resolve(true), { once: true });
      link.addEventListener('error', () => resolve(false), { once: true });
    }))).then(results => results.every(Boolean)) : undefined;
  const hasHostFullscreen = Boolean(options.contained && options.toggleHostFullscreen);
  const narrowFullscreen = hasHostFullscreen ? matchMedia('(max-width: 767px)') : null;
  let hostFullscreen = options.hostFullscreen;
  const initialProjectPage = options.initialView === 'host-results' && options.restoreWorkLocation === false ? 'host-results' : 'overview';
  const state = { view:projectWorkbench?initialProjectPage:hasResultHome?'host-results':options.initialView&&LABELS[options.initialView]?options.initialView:(options.preview?'pulse':'board'),open:Boolean(options.preview && options.whalePreviewState !== 'eating' || options.initialOpen),preview:Boolean(options.preview),boardFilter:'all',
    selected:'K-DESIGN',moduleMode:'dependencies',moduleDisplay:null,moduleScope:'direct',asOf:null,head:options.preview?'48':'0',data:null,meta:null,error:null,
    taskRef:options.preview?SAMPLE.taskRef:null, zoom:1,stage:6,outputFilter:'all',contextBudget:6400,
    scenario:'human',simulation:null,loading:false,catalog:null,search:false,traceDepth:3,traceDirection:'both',
    selectedAttempt:'attempt-b',projectId:options.preview?SAMPLE.project.id:null,disposed:false,generation:0,request:0,theme:'light',
    projects:options.preview?structuredClone(PREVIEW_PROJECTS):[],projectKey:options.preview?(options.emptyProject?'empty-example':'delivery-example'):null,route:null,
    activeTaskId:options.preview?SAMPLE.taskRef.object_id:null,navStack:[],inspector:null,
    cognitiveTaskId:null,cognitiveLeftPlanId:null,cognitiveRightPlanId:null,architectureScope:'project',studioMenuOpen:false,
    pulseFacts:null,pulseFactsLoading:false,pulseFactsError:null,inboxConfigured:null,
  };
  const whaleTargets = {
    version: projectWorkbench ? 'project-versions' : 'versions',
    candidate: projectWorkbench ? 'execution' : 'compare',
    diagnostics: projectWorkbench ? 'capabilities' : 'lifecycle',
  };
  let whale;
  let mascotContext = {};
  let whaleViewing = state.open;
  let whaleRead;
  let initialWhaleTarget = Object.hasOwn(whaleTargets, options.initialWhaleTarget) ? options.initialWhaleTarget : null;
  state.shell=shell;
  let displayedView;
  const executionPositions = new Map();
  let renderedExecutionOwner;
  let displayedModule;
  let displayedInspector;
  let displayedAtlasAuxiliary;
  let displayedAtlasCandidate;
  let observedSessionEnd = null;
  let awaitingObservedTerminal = false;
  let freshProblem;
  let displayedRoute;
  let moduleReaderOrigin;
  let compactModules = false;
  let { compactAuxiliary } = projectShellLayout(anchor.clientWidth, anchor.clientHeight);
  let initialWorkRestored = false;
  let catalogStatus = 'catalog-loading';
  let catalogReason = null;
  let catalogFlight;
  let authorizationLost = false;
  let activeStudioScope;
  const moduleDisplay = () => state.moduleDisplay ?? (compactModules ? 'list' : 'diagram');
  const emptyLearning = () => ({page:null,status:'idle',message:null,pending:null,locked:new Map(),policyUnknown:false});
  const learning = emptyLearning();
  const collaboration = {value:options.hostCollaboration,pending:null,message:null,uncertain:false};
  const continuity={pending:false,unknown:new Set()};
  let studio = projectWorkbench ? createStudioForScope() : null;
  function createStudioForScope() {
    return createProjectStudio({
    read: () => workspace.snapshot(), results: hostResults, readSources: options.readWorkSources, readRecord: options.readProjectRecord,
    readDirectory: options.readProjectDirectory,
    identity: () => options.hostProject?.name || projectName(),
    activity: () => hostActivityText.get(state.hostActivity) ?? '',
    isRunning: () => state.hostActivity === 'running' && options.isVisible?.() !== false && !document.hidden,
    attention: () => projectAttention(),
    run: options.writeProjectContinuity, recoverOperations: options.recoverProjectContinuity,
    isWriteScopeCurrent: options.isProjectWriteScopeCurrent,
    readFormalWorkflow: options.workflow ? async (ref, checkRef, asOf) => {
      const request = { action: 'read', task_ref: ref, ...(checkRef ? { check_ref: checkRef } : {}) };
      if (asOf == null) return options.workflow(request);
      if (!state.asOf && options.workflowReadOnly !== true && !checkRef) {
        const live = await Promise.resolve().then(() => options.workflow(request)).catch(() => null);
        if (live?.status === 'available' && live.stale === false && live.asOf === asOf) return live;
      }
      return options.workflow({ ...request, as_of_seq: asOf });
    } : undefined,
    reload: () => workspace.load(), navigate, render, dialog, closeDialog, notify: toast,
    focus: (selector, scroll) => queueMicrotask(() => focusControl(selector, scroll)),
    openSession: options.openHostSession, createConversation: options.createHostConversation,
    openBoundConversation: options.openBoundHostConversation, activeConversationId: options.currentConversationId,
    canDiscussProject: () => ide?.canDiscussProject() === true,
    reviewNativeDraft: () => ide?.act('ide:review-activation'),
    discussProject: seedText => {
      if (!ide || ide.state.legacyView || state.view !== ide.state.surface) return false;
      const projectOverview = state.view === 'overview';
      const projectModule = state.view === 'modules' && ide.state.focus.level === 'project';
      if (!projectOverview && !projectModule) return false;
      const firstSheet = projectOverview && Boolean(shell.querySelector('.desk-first-sheet'));
      return ide.discussProject(seedText, { allowEmptyIntake: firstSheet });
    },
    showConversation: options.showHostConversation, openFile: options.openHostFile,
    openFormalTask,
    viewCollaboration: () => projectWorkbenchCollaboration(collaboration),
    readLearning: options.projectLearning ? () => learning : undefined,
    });
  }

  // Project-level attention shared by the studio pages and the module IDE.
  function projectAttention() {
    const data = workspace.snapshot().data;
    const decisions = managedImpacts(data).flatMap(item => {
      const key = managedImpactKey(item);
      return key && ['open', 'reopened'].includes(item.decision_state) ? [{
        title: item.summary, detail: item.next_step, label: '查看受管影响', action: 'locate-managed-impact:' + key,
      }] : [];
    });
    const page = hostResults();
    const outcomes = { aborted: '回合已停止', blocked: '回合受阻', interrupted: '回合已中断',
      error: '回合报错', 'max-tokens': '回合达到长度上限' };
    const failures = (page?.items ?? []).flatMap((item, index) => item.hostState === 'completed' ? [] : [{
      title: outcomes[item.hostState] ?? '回合终态待核对',
      detail: Number.isSafeInteger(item.turn) ? `原会话第 ${item.turn} 回合` : '请核对原会话',
      label: page.sessionNavigation ? '打开原会话' : '查看问题',
      action: page.sessionNavigation ? 'host-result-session:' + index : 'navigate:errors',
    }]);
    const continuityData = data?.projectContinuity;
    const modulesById = new Map((continuityData?.businessModules ?? []).map(module => [module.id, module.name]));
    const worksById = new Map((continuityData?.works ?? []).map(work => [work.id, work.title]));
    const businessImpacts = (continuityData?.impacts ?? []).filter(item => !item.decision).map(item => {
      const label = item.kind === 'work' ? worksById.get(item.id) ?? '工作' : modulesById.get(item.id) ?? '模块';
      return { title: label + ' · 仍引用原要求', detail: item.reason,
        label: '查看业务影响', action: 'project-studio:locate-impact:' + encodeURIComponent(item.id) + ':' + item.kind };
    });
    return [...decisions, ...businessImpacts, ...failures];
  }

  let ide = projectWorkbench ? createIdeForWorkbench() : null;

  function createIdeForWorkbench() {
    const readHostSessions = () => {
      if (typeof options.hostSessions === 'function') return options.hostSessions();
      if (Array.isArray(options.hostSessions)) return options.hostSessions;
      const snap = options.sessions?.list?.getSnapshot?.() ?? options.sessions?.getSnapshot?.();
      if (snap?.byId && typeof snap.byId === 'object') {
        const entries = snap.byId instanceof Map ? [...snap.byId.entries()] : Object.entries(snap.byId);
        return entries.map(([id, item]) => ({
          sessionId: item?.sessionId ?? item?.id ?? id,
          title: item?.title ?? item?.name ?? '',
          running: Boolean(item?.running),
          agentAvailable: Boolean(item?.agentAvailable),
        }));
      }
      return [];
    };
    const revealHostConversation = options.revealHostConversation ?? options.revealConversation
      ?? (options.hostDisplay?.revealConversation && options.currentConversationId
        ? targetId => (!targetId || targetId === options.currentConversationId) &&
          options.hostDisplay.revealConversation(options.currentConversationId, container, hostFullscreen)
        : undefined);
    const importScope = ({currentOnly = true} = {}) => {
      const selected = state.projects.find(row => row.key === state.projectKey);
      const projectId = state.projectId ?? selected?.projectId ?? options.hostProject?.projectId;
      const storeId = workspace.snapshot().data?.storeId ?? selected?.storeId ?? options.hostProject?.storeId;
      if (authorizationLost || (currentOnly && state.asOf) || !state.projectKey || !projectId || !storeId ||
          (!options.hostProject && selected?.projectImport !== true)) return null;
      return { projectKey: state.projectKey, projectId, storeId };
    };
    const details = options.createProjectDetails?.(() => importScope({currentOnly: false}));
    const writeHandoff = options.createCrossPlatformWriter?.(importScope);
    return createModuleIde({
      mode: 'live',
      currentConversationId: options.currentConversationId,
      hostSessions: options.hostSessions ?? (options.sessions ? readHostSessions : undefined),
      get hostWorkspaceScan() { return options.hostWorkspaceScan ?? null; },
      get hostOutlineName() { return options.hostOutlineName ?? 'outline'; },
      get hostProjects() { return Array.isArray(options.hostProjects) ? options.hostProjects : []; },
      get hostProject() { return options.hostProject ?? null; },
      switchProject: typeof options.switchProject === 'function' ? options.switchProject : undefined,
      get openProjectPicker() {
        return typeof options.openProjectPicker === 'function' ? options.openProjectPicker :
          (options.catalog && state.projects?.length > 1 ? manageProjects : undefined);
      },
      nativeConversation: options.nativeConversation ?? options.createNativeConversation?.(() => ({
        projectKey: state.projectKey, projectId: state.projectId, storeId: workspace.snapshot().data?.storeId,
      })),
      projectImport: options.createProjectImport?.(importScope),
      projectImportScope: importScope,
      projectImportLive: () => !authorizationLost && !state.asOf && readVisible(),
      initialProjectImport: options.initialProjectImport,
      nativeConversationLive: () => !state.asOf && readVisible() && state.open,
      nativeDraftHostScope: options.nativeDraftHostScope ?? (() => options.currentConversationId && ['dsh', options.currentConversationId]),
      hostActivity: () => state.hostActivity,
      showHostConversation: options.showHostConversation ?? revealHostConversation,
      phaseApprovalLive: () => !state.asOf && readVisible(),
      backgroundActivityLive: () => !state.preview && !state.asOf && state.open && readVisible(),
      mascotActivityLive: () => !state.preview && !state.asOf && !authorizationLost &&
        (!options.mascotSessionActive || options.mascotSessionActive()),
      testApprovalAvailable: () => collaboration.value?.state === 'ready' && collaboration.value.testApproval === 'available',
      loadLearning: options.projectLearning?.read ? cursor => readProjectLearning(cursor) : undefined,
      readErrorLibrary: options.library,
      readSkillCatalog: options.readSkillCatalog,
      readGovernanceSource: options.readGovernanceSource,
      createSkill: options.createSkill,
      importSkill: options.importSkill,
      openHostFile: options.openHostFile && (async (path, button) => {
        const cancel = ide?.prepareFileReturn(path, button);
        try {
          const result = await options.openHostFile(path);
          if (result === false) cancel?.();
          return result;
        } catch (error) {
          cancel?.();
          throw error;
        }
      }),
      isHostVisible: () => readVisible(),
      readWorkSources: options.readWorkSources,
      readProfile: options.readProfile,
      renderContext: options.renderContext,
      projectManagementSession: options.projectManagementSession,
      openProjectManagementSession: options.openProjectManagementSession,
      toggleTheme: () => cycleTheme(),
      appearance: () => ({ theme: themeMode, density, packName: appearancePack?.name, presetId: activePresetId() }),
      applyAppearancePreset: id => {
        const preset = APPEARANCE_PRESETS.find(choice => choice.id === id);
        if (preset) saveAppearancePack(preset.pack);
      },
      openAppearanceImport: () => openAppearanceImport({ dialog, closeDialog, active: appearancePack, mode: resolvedTheme, save: saveAppearancePack }),
      resetAppearancePack: () => saveAppearancePack(null),
      setAppearance,
      snapshot: () => {
        const snapshot = adaptRegisteredWorkspace(workspace.snapshot());
        if (state.preview || snapshot.data || state.projectKey) return snapshot;
        return { ...snapshot, workspaceRead: { ...snapshot.workspaceRead, status: catalogStatus, reason: catalogReason } };
      },
      readDirectory: options.readProjectDirectory ?? details?.readDirectory,
      readRecord: options.readProjectRecord ?? details?.readRecord,
      readMaintenanceDocument: options.readMaintenanceDocument,
      readProjectArchitectureSource: options.readProjectArchitectureSource,
      get readModuleRecords() {
        return options.readModuleRecords ?? (importScope({currentOnly:false}) ? details?.readModuleRecords : undefined);
      },
      get readProjectMarkdown() {
        return options.readProjectMarkdown ?? (importScope({currentOnly:false}) ? details?.readProjectMarkdown : undefined);
      },
      conversationHost: options.conversationHost,
      get saveCrossPlatformConversation() {
        return options.saveCrossPlatformConversation ?? (importScope() ? writeHandoff : undefined);
      },
      workflowRead: options.workflow,
      results: () => hostResults(),
      loadOlderResults: async cursor => {
        if (state.asOf || !cursor || !options.hostResultPage) return null;
        try { return await options.hostResultPage(cursor); } catch { return null; }
      },
      learning: () => learning,
      attention: () => projectAttention(),
      identity: () => options.hostProject?.name || projectName(),
      host: {
        openSession: options.openHostSession ?? options.openSession,
        createConversation: options.createHostConversation ?? options.createConversation,
        createIndependentConversation: options.createIndependentConversation,
        openCrossPlatformConversation: options.openCrossPlatformConversation,
        openProjectDiscussion: options.openProjectDiscussion,
        showConversation: options.showHostConversation,
        revealConversation: revealHostConversation,
      },
      render: () => render(),
      refresh: () => {
        if (!state.preview && !state.projectKey && catalogStatus !== 'catalog-selection') return loadCatalog();
        refreshAll();
        return workspace.load();
      },
      navigate: (view, previousIde, { record, fromFinder, fromAttention, restoredVersionOrigin } = {}) => {
        if (record === false && state.view === 'project-versions' && restoredVersionOrigin) {
          consumeRestoredVersionOrigin(state.navStack, restoredVersionOrigin, ide?.location());
        }
        return navigate(view, { previousIde, record, fromFinder, fromAttention });
      },
      hasFinderReturn: () => state.navStack.at(-1)?.fromFinder === true,
      hasBusinessReturn: () => ide?.isBusinessOriginCurrent(state.navStack.at(-1)?.ideRoute),
      hasBranchConversationReturn: () => {
        const previous = state.navStack.at(-1)?.ideRoute;
        const current = ide?.location();
        return current?.surface === 'conversations' && Boolean(current.focus?.attemptId) &&
          previous?.surface === 'conversations' && previous.scope === current.scope &&
          previous.focus?.moduleId === current.focus.moduleId && previous.focus?.workId === current.focus.workId &&
          Boolean(previous.sessionId) && previous.sessionId !== current.sessionId;
      },
      hasAttentionReturn: () => {
        const previous = state.navStack.at(-1);
        return previous?.fromAttention === true && Boolean(previous.ideRoute) && previous.ideRoute.scope === ide?.location()?.scope;
      },
      fullProjectFinder: typeof options.readProjectDirectory === 'function',
      dialog: (title, body, apply) => dialog(title, apply && !body.includes('data-dialog-apply')
        ? body + '<div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>确认</button></div>' : body, apply),
      closeDialog, toast,
      focus: (selector, scroll) => focusControl(selector, scroll),
      run: options.writeProjectContinuity,
      recoverOperations: options.recoverProjectContinuity,
      isReadScopeCurrent: options.isProjectReadScopeCurrent,
      isWriteScopeCurrent: options.isProjectWriteScopeCurrent,
      enableBranchAdoption: options.enableBranchAdoption,
      branchDecisionRecovery: (...args) => studio?.branchDecisionRecovery(...args),
      canConfirmWorkResult: workId => studio?.canConfirmWorkResult(workId) ?? false,
      renderHomeIntake: firstSheet => studio?.homeIntakeView(firstSheet),
      saveHomeProduct: (change, current) => {
        const source = studio;
        const generation = state.generation;
        const view = state.view;
        return source?.updateProductDeclaration(change, {
          current: () => !state.disposed && studio === source && state.generation === generation &&
            state.view === view && !state.asOf && current(),
        });
      },
      inlineBranchDecision: context => {
        const source = studio;
        const view = state.view;
        const generation = state.generation;
        return source?.inlineBranchDecision({
          ...context,
          current: () => !state.disposed && studio === source && state.generation === generation &&
            state.view === view && !state.asOf && context.current(),
        });
      },
      inlineStudioAction: (action, context) => {
        const source = studio;
        const view = state.view;
        const generation = state.generation;
        return source?.inlineAction(action, {
          ...context,
          current: () => !state.disposed && studio === source && state.generation === generation &&
            state.view === view && !state.asOf && context.current(),
        });
      },
      studioAction: (action, route) => {
        if (!studio) return;
        studio.restoreLocation(route ?? null);
        void studio.act(action.startsWith('project-studio:') ? action.slice('project-studio:'.length) : action, action);
      },
      openLegacy: (view, route) => openLegacyWorkbenchView(view, route),
      toggleTools: () => { state.studioMenuOpen = !state.studioMenuOpen; render(); },
      openGeneralWorkbench: options.openGeneralWorkbench,
      showHostProjectConnection: options.showHostProjectConnection,
      setMotion: enabled => { container.setAttribute('data-motion', enabled ? 'on' : 'off'); },
      container, root, shell,
    });
  }

  function openLegacyWorkbenchView(view, route) {
    if (!studio) return;
    const previousLocation = studio.location();
    studio.restoreLocation(route ?? null);
    void navigate(view, { studio: true, previousLocation });
  }

  function openFormalTask(binding, workTitle, trigger) {    const location = studio.location();
    const source = workspace.snapshot();
    const selectedInGroup = location?.kind === 'module' && Boolean(location.workId) &&
      binding.workRef?.object_id === location.workId && equalStudioScope(location.groupScope, studioScope(source)) &&
      location.asOf === String(source.data?.asOf) && source.workspaceRead?.status === 'available' && !source.workspaceRead?.stale;
    if ((location?.kind !== 'work' && !selectedInGroup) || state.asOf) return;
    const origin = { view: state.view, studioRoute: location, linkedTaskOrigin: true,
      activeTaskId: state.activeTaskId, taskRef: state.taskRef,
      returnAction: trigger, scroll: shell.querySelector('.main')?.scrollTop ?? 0 };
    const tab = ['dispatch_ready', 'executing', 'verifying'].includes(binding.phase) ? 'execution' :
      ['delivery_ready', 'approval_pending', 'delivering', 'closed'].includes(binding.phase) ? 'closeout' : 'design';
    state.navStack.push(origin);
    if (!workspace.openExactTask(binding.taskRef, workTitle, tab)) {
      state.navStack.pop();
      toast('正式任务的精确引用暂不可核对。');
    }
  }

  function continuityReady() {
    const source=workspace.snapshot().workspaceRead;
    return Boolean(options.writeProjectContinuity&&collaboration.value?.state==='ready'&&source.status==='available'&&!source.stale);
  }

  function tasksForSourceLink(result) {
    return (workspace.snapshot().data?.tasks??[]).flatMap(task=>{
      const ref=exactWorkflowTaskRef(task,state.projectId);
      const linked=result&&task.sourceResults?.some(source=>source.sessionId===result.sessionId&&source.endSeq===result.endSeq);
      return ref&&!linked?[{title:task.title,ref}]:[];
    });
  }

  async function recordContinuity(panel, input, operationKey) {
    const feedback=panel.querySelector('[data-error]');
    if (!continuityReady() || continuity.pending || continuity.unknown.has(operationKey)) {
      feedback.textContent='当前来源或原操作仍待核对。';
      return;
    }
    continuity.pending=true;
    try {
      await options.writeProjectContinuity(input);
      if (state.disposed) return;
      closeDialog();
      await workspace.load();
      if (!state.disposed) toast('项目记录已更新。');
    } catch (error) {
      if (!error.status || error.status>=500 || (error.status>=200&&error.status<300)) {
        continuity.unknown.add(operationKey);
        feedback.textContent='提交结果未知。刷新后核对记录，原动作保持提交锁。';
      } else {
        feedback.textContent=error.status===409?'来源或依据已变化。刷新后再核对。':'当前项目没有接受此操作。';
      }
    } finally {
      continuity.pending=false;
    }
  }

  function attachProjectResult(index) {
    if (!continuityReady()) return;
    const result=hostResults()?.items[index];
    if (!result) return;
    const tasks=tasksForSourceLink(result);
    if (!tasks.length) { toast('当前读取的任务已关联此回合。'); return; }
    dialog('关联成果来源',`<div class="studio-experience-form"><p>${esc(result.request.text||'当前所选宿主回合')}</p>
      <label>已有受管任务<select name="task">${tasks.map((task,taskIndex)=>`<option value="${taskIndex}">${esc(task.title)}</option>`).join('')}</select></label>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>关联这个回合</button></div></div>`,panel=>{
      const task=tasks[Number(panel.querySelector('select').value)]?.ref;
      if (!task) {
        panel.querySelector('[data-error]').textContent='请选择已有受管任务。';
        return;
      }
      const key=JSON.stringify(['attach',task.object_id,task.revision_id,result.sessionId,result.endSeq]);
      return recordContinuity(panel,{action:'attach-result',task,sourceSession:result.sessionId,endSeq:result.endSeq},key);
    });
  }

  function managedImpacts(data) {
    const page = data?.projectImpact;
    return page?.as_of_seq === data?.asOf && Array.isArray(page?.impacts) ?
      page.impacts.filter(item => item.ref?.project_id === data.projectId) : [];
  }

  function decideProjectImpact(key) {
    if (!continuityReady()) return;
    const impact = managedImpacts(workspace.snapshot().data).find(item => managedImpactKey(item) === key);
    if (!impact?.ref || !impact.basis || !['open','reopened'].includes(impact.decision_state)) return;
    dialog('处理版本影响',`<div class="studio-experience-form"><p>${esc(impact.summary)}</p>
      <label>决定<select name="disposition"><option value="continue_pinned">按固定版本继续</option><option value="revise_plan">调整方案</option><option value="monitor">继续观察</option></select></label>
      <label>理由<textarea name="reason"></textarea></label>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>记录决定</button></div></div>`,panel=>{
      const reason=panel.querySelector('[name="reason"]').value.trim();
      if (!reason) {
        panel.querySelector('[data-error]').textContent='填写理由后可以记录。';
        return;
      }
      const disposition=panel.querySelector('[name="disposition"]').value;
      const key=JSON.stringify(['impact',impact.ref.object_id,impact.ref.revision_id,impact.basis]);
      return recordContinuity(panel,{action:'decide-impact',source:impact.ref,basis:impact.basis,disposition,reason},key);
    });
  }

  function setHostCollaboration(value) {
    if (JSON.stringify(collaboration.value)===JSON.stringify(value)) return;
    collaboration.value=value;
    if (['reload_required','ready'].includes(value?.state)) {
      collaboration.uncertain=false;
      collaboration.message=null;
    }
    if (!state.disposed && state.view==='conversations') render();
  }

  async function changeHostCollaboration(action) {
    const control=options.projectCollaboration?.[action];
    if (!control || collaboration.pending) return;
    if (action==='enable' && (collaboration.uncertain || collaboration.value?.state!=='disabled' || !collaboration.value.can_enable)) return;
    if (action==='reopen' && collaboration.value?.state!=='reload_required') return;
    collaboration.pending=action;
    collaboration.message=action==='enable'?'正在核对协作启用。':action==='read'?'正在读取协作状态。':'正在打开项目会话。';
    render();
    try {
      const value=await control();
      if (action!=='reopen') {
        setHostCollaboration(value);
        if (['reload_required','ready'].includes(value?.state)) await workspace.load();
      }
      collaboration.message=collaboration.uncertain?'启用结果仍待核对。':null;
    } catch (error) {
      if (action==='enable' && error.status!==403) collaboration.uncertain=true;
      if (action==='enable' && error.status===403 && collaboration.value) collaboration.value={...collaboration.value,can_enable:false};
      collaboration.message=action==='reopen'?'项目会话暂时无法打开。':'项目协作状态待核对。';
    } finally {
      collaboration.pending=null;
      if (!state.disposed) render();
    }
  }

  function learningContext() {
    const scope = studioScope(workspace.snapshot());
    return scope && !state.asOf && !authorizationLost ? { scope, generation: state.generation } : null;
  }

  function learningContextIsCurrent({ scope, generation }) {
    return !state.disposed && !authorizationLost && generation === state.generation && equalStudioScope(scope, activeStudioScope);
  }

  function assertLearningScope(page, { scope }) {
    if (!learningPageMatchesScope(page, scope) || !Array.isArray(page.experiences)) {
      throw Object.assign(new Error('项目经验读取范围无法核对。'), { status: 403 });
    }
  }

  async function readProjectLearning(cursor) {
    const context = learningContext();
    if (!context || !options.projectLearning?.read || learning.pending!==null || learning.status==='loading') return;
    learning.status='loading';
    render();
    try {
      const page=await options.projectLearning.read(cursor);
      if (!learningContextIsCurrent(context)) return;
      assertLearningScope(page, context);
      if (cursor && page.as_of_seq !== learning.page?.as_of_seq) throw new Error('经验分页水位已变化');
      for (const item of page.experiences) {
        const held=learning.locked.get(item.ref.object_id);
        if (held && held!==item.ref.revision_id) learning.locked.delete(item.ref.object_id);
      }
      if (learning.policyUnknown && (page.policy?.ref?.digest ?? null) !== learning.policyUnknown.digest) learning.policyUnknown=false;
      Object.assign(learning,{page,status:'ready',message:learning.locked.size?'原提交仍待核对，请保留当前版本的提交锁。':null});
    } catch (error) {
      if (!learningContextIsCurrent(context)) return;
      const unavailable=[401,403,404,405,422].includes(error.status);
      learning.status=unavailable?'unavailable':'failed';
      if (unavailable) learning.page=null;
      learning.message=learning.page?'经验来源暂不可读取，保留上一次读取。':null;
    }
    render();
  }

  async function updateProjectLearning(input) {
    const ref=input.ref;
    const context = learningContext();
    if (!context || !learningPageMatchesScope(learning.page, context.scope) || ref?.project_id!==context.scope.projectId ||
      options.isProjectWriteScopeCurrent?.()===false || learning.pending!==null || learning.status!=='ready' || !learning.page?.can_review
      || learning.locked.get(ref.object_id)===ref.revision_id) return false;
    learning.pending=ref.object_id;
    learning.message='正在提交当前经验版本。';
    render();
    let changed=false;
    try {
      const page=await options.projectLearning.update(input);
      if (!learningContextIsCurrent(context)) return false;
      assertLearningScope(page, context);
      learning.page=page;
      learning.message='处理已由项目记录确认。';
      changed=true;
    } catch (error) {
      if (!learningContextIsCurrent(context)) return false;
      learning.status='failed';
      if (error.status===409) learning.message='经验版本已变化。重新读取后核对当前来源。';
      else if ([401,403,404].includes(error.status)) {
        learning.page=null;
        learning.status='unavailable';
        learning.message='当前连接无法读取或审阅此经验。';
      }
      else {
        learning.locked.set(ref.object_id,ref.revision_id);
        learning.message='提交结果待核对。可重新读取，原版本保持提交锁。';
      }
    } finally {
      if (learningContextIsCurrent(context)) {
        learning.pending=null;
        render();
      }
    }
    if (changed && state.view==='project-library') {
      const card=[...shell.querySelectorAll('[data-project-experience]')].find(element=>element.dataset.projectExperience===ref.object_id);
      card?.querySelector('summary')?.focus({preventScroll:true});
    }
    return changed;
  }

  async function updateLearningPolicy(enabled) {
    const context = learningContext();
    if (!context || !learningPageMatchesScope(learning.page, context.scope) || options.isProjectWriteScopeCurrent?.()===false || learning.status !== 'ready' ||
      learning.pending || !learning.page?.policy?.can_edit || learning.policyUnknown) return;
    const ref = learning.page.policy.ref ?? null;
    learning.pending = 'policy';
    learning.message = '正在保存经验设置。';
    render();
    try {
      const page = await options.projectLearning.update({ action: 'set-policy', ref, enabled });
      if (!learningContextIsCurrent(context)) return;
      assertLearningScope(page, context);
      learning.page = page;
      learning.message = '经验设置已保存。';
    } catch (error) {
      if (!learningContextIsCurrent(context)) return;
      learning.status = 'failed';
      if (!error.status || error.status >= 500 || error.status < 300) {
        learning.policyUnknown = { digest: ref?.digest ?? null };
        learning.message = '提交结果待核对。请重新读取设置。';
      } else if ([401,403,404].includes(error.status)) {
        learning.page=null;
        learning.status='unavailable';
        learning.message='当前连接无法读取或更新项目参考设置。';
      } else learning.message = '项目参考设置未能保存。';
    } finally {
      if (learningContextIsCurrent(context)) {
        learning.pending = null;
        render();
      }
    }
  }

  function reviewLearningUse(item) {
    if (learning.page?.policy?.state !== 'enabled') {
      void updateProjectLearning({ action: 'allow', ref: item.ref });
      return;
    }
    const scope = item.applicability ?? {};
    const line = values => (values ?? []).join('\n');
    const field = (title, name, values) => `<label>${title}<textarea name="${name}">${esc(line(values))}</textarea></label>`;
    dialog('核对经验适用范围', `<div class="studio-form">
      ${field('须匹配的线索（每行一项）','required_phrases',scope.required_phrases)}
      ${field('对应工具（每行一项）','action_tools',scope.action_tools)}
      <details><summary>排除条件与文件</summary>${field('排除线索','excluded_phrases',scope.excluded_phrases)}${field('项目内文件路径','target_paths',scope.target_paths)}</details>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>允许以后参考</button></div>
      </div>`, async panel => {
      const read = name => panel.querySelector(`[name="${name}"]`).value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
      const applicability = Object.fromEntries(['required_phrases','action_tools','excluded_phrases','target_paths'].map(name => [name, read(name)]));
      if (!applicability.required_phrases.length || !applicability.action_tools.length) {
        panel.querySelector('[data-error]').textContent = '填写可核对的匹配线索和动作后可以保存。';
        return;
      }
      if (!applicability.target_paths.length) delete applicability.target_paths;
      if (await updateProjectLearning({ action: 'allow', ref: item.ref, applicability })) closeDialog();
      else panel.querySelector('[data-error]').textContent = learning.message ?? '暂时无法保存。';
    });
  }

  function amendProjectLearning(item) {
    const lines=value=>String(value??'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
    dialog('修改建议',`<div class="studio-experience-form">
      <label>标题<input name="title" value="${esc(item.title)}"></label>
      <label>做法<textarea name="summary">${esc(item.summary)}</textarea></label>
      <label>适用条件，每行一项<textarea name="conditions">${esc((item.conditions??[]).join('\n'))}</textarea></label>
      <label>匹配线索，每行一项<textarea name="phrases">${esc((item.phrases??[]).join('\n'))}</textarea></label>
      <label>修订说明<input name="reason"></label><p data-error role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>保存为经验建议</button></div>
    </div>`,async panel=>{
      const value=name=>panel.querySelector(`[name="${name}"]`).value.trim();
      const title=value('title'),summary=value('summary'),conditions=lines(value('conditions')),phrases=lines(value('phrases'));
      if (!title || !summary || !conditions.length || !phrases.length) {
        panel.querySelector('[data-error]').textContent='请填写名称、做法、适用条件和匹配线索。';
        return;
      }
      const reason=value('reason');
      if (await updateProjectLearning({action:'amend',ref:item.ref,title,summary,conditions,phrases,...reason?{reason}:{}})) closeDialog();
      else panel.querySelector('[data-error]').textContent=learning.message??'暂时无法保存建议。';
    });
  }

  const projectNavigation = [
    ['overview','项目','projects',['overview','pulse','board','requirements','project-impact','project-managed-impact','errors','capabilities','project-technical-capabilities']],
    ['modules','模块','modules',['modules','project-relations','project-kernel']],
    ['conversations','对话','conversations',['conversations']],
    ['execution','执行','tasks',['execution','project-managed','tasks','dispatch','compare','delivery','current-basis','execution-evidence','lifecycle']],
    ['project-versions','资料与版本','history',['project-versions','project-documents','host-results','outputs','records']],
    ['project-library','学习','skill',['project-library','knowledge','skills']],
  ];
  const studioGroups = [
    ['project','项目与依据',[['overview','项目首页'],['requirements','项目需求'],['project-impact','业务版本影响'],['project-managed-impact','受管版本影响'],['errors','问题与待核对']]],
    ['groups','模块与关系',[['modules','模块目录'],['project-relations','业务关系'],['project-kernel','内核技术目录']]],
    ['execution','工作与执行',[['conversations','项目工作'], ...(ide ? [['execution','执行']] : []), ['project-managed','受管任务'],['current-basis','当前执行依据'],['execution-evidence','执行与验收证据'],['lifecycle','生命周期']]],
    ['documents','资料与版本',[['project-documents','项目资料'],['project-versions','版本与组合'],['host-results','工作区成果'],['records','项目记录'],['project-library','项目经验'],['knowledge','可复用知识'],['skills','方法目录']]],
    ['connection','项目连接',[['capabilities','能力与连接'], ...(ide ? [['project-technical-capabilities','内核技术能力']] : [])]],
  ];
  const projectPages = new Set(['project-skills', 'project-errors', ...projectNavigation.flatMap(entry => entry[3]), ...studioGroups.flatMap(entry => entry[2].map(([id]) => id))]);
  const openedNavigationGroups = new Map();
  const openObjects = new Map();
  let draggedObject;
  let previousOrder;
  const closedNotes = new Map();
  const surfacePositions = new Map();
  let visibleSurface;
  let personalStateLoaded = false;
  let visibleObjectKey = null;

  function projectNavigationLabel(view) {
    return studioGroups.flatMap(([, , pages]) => pages).find(([id]) => id === view)?.[1] ?? LABELS[view];
  }

  function objectIdentity(route, data) {
    if (!route?.id) return null;
    if (route.kind === 'document') return { key: 'document:' + route.id, label: route.label || '版本资料', detail: route.detail || '固定版本', icon: 'book' };
    const modules = new Map((data.businessModules ?? []).map(module => [module.id, module]));
    const path = id => modules.has(id) ? modulePath(modules.get(id), modules).map(node => node.name || (node.unavailable ? '上级待核对' : '模块')).join(' › ') : '';
    if (route.kind === 'work') {
      const item = data.works?.find(row => row.id === route.id);
      return { key: 'work:' + route.id, label: item?.title || route.label || '工作', detail: path(item?.moduleId) || '执行工作', identifier:route.id, icon: 'tasks' };
    }
    if (['module','relations'].includes(route.kind)) {
      const module = data.businessModules?.find(row => row.id === route.id);
      const parent = path(module?.parentId);
      return { key: route.kind + ':' + route.id, label: module?.name || route.label || '模块', detail: [parent, route.kind === 'relations' ? '业务关系' : '模块'].filter(Boolean).join(' · '), identifier:route.id, icon: 'modules' };
    }
    return null;
  }

  function trackOpenObject() {
    visibleSurface = state.view;
    if (ide) { visibleObjectKey = null; return; }
    for (const [key, entry] of openObjects) {
      if (entry.route.kind === 'document' && !studio.canListDocument(entry.route)) openObjects.delete(key);
    }
    const read = workspace.snapshot();
    const scope = studioScope(read);
    if (!scope || state.route || state.asOf) { visibleObjectKey = null; return; }
    const route = studio.location();
    const identity = objectIdentity(route, read.data.projectContinuity);
    visibleObjectKey = identity?.key ?? null;
    if (!identity) return;
    const entry = openObjects.get(identity.key) ?? { scroll: 0, note: closedNotes.get(identity.key) || '', noteOpen: false };
    openObjects.set(identity.key, Object.assign(entry, identity, { view: state.view, route: structuredClone(route) }));
  }

  function captureObjectPosition(event) {
    const main = shell.querySelector('.studio-main');
    if (!main || !visibleSurface || authorizationLost || (main.dataset.objectKey || null) !== visibleObjectKey) return;
    const field = ['focusout','keyup','select'].includes(event?.type) ? event.target : root.activeElement;
    let entry = openObjects.get(visibleObjectKey);
    if (!entry) {
      if (!field?.matches('textarea,input,select') || !field.closest('[data-studio-form]')) return;
      entry = surfacePositions.get(visibleSurface) ?? {};
      surfacePositions.set(visibleSurface, entry);
    }
    entry.scroll = main.scrollTop;
    if (!main.contains(field) || field === main) return;
    if (field.matches('[data-object-note]')) entry.focusAt = '[data-object-note]';
    else if (field.name && field.closest('[data-studio-form]')) {
      const form = CSS.escape(field.closest('[data-studio-form]').dataset.studioForm);
      const module = field.closest('[data-studio-module]')?.dataset.studioModule;
      const row = module === undefined ? '' : ` [data-studio-module="${CSS.escape(module)}"]`;
      entry.focusAt = `[data-studio-form="${form}"]${row} [name="${CSS.escape(field.name)}"]`;
    } else if (field.dataset.action) entry.focusAt = `[data-action="${CSS.escape(field.dataset.action)}"]`;
    if (typeof field.selectionStart === 'number') {
      entry.selection = [field.selectionStart, field.selectionEnd, field.selectionDirection];
      if (field.matches('[data-object-note]')) {
        entry.editor = {focusAt:entry.focusAt, selection:[...entry.selection], scroll:main.scrollTop, fieldScroll:field.scrollTop};
      }
    }
  }

  function restoreObjectPosition(entry, resumeEditor = false) {
    const main = shell.querySelector('.studio-main');
    if (!main || !entry || (entry.key && entry.key !== visibleObjectKey)) return false;
    const saved = resumeEditor && entry.noteOpen && entry.editor ? entry.editor : entry;
    const field = saved.focusAt && main.querySelector(saved.focusAt);
    const selection = saved.selection && [...saved.selection];
    if (field) {
      field.focus({preventScroll:true});
      if (field.setSelectionRange && selection && typeof field.selectionStart === 'number') field.setSelectionRange(...selection);
      if (saved.fieldScroll != null) field.scrollTop = saved.fieldScroll;
    } else if (entry.key) focusControl(['.studio-main h1','#kw-main']);
    else return false;
    main.scrollTop = saved.scroll ?? 0;
    return true;
  }

  async function activateObject(key) {
    const entry = openObjects.get(key);
    if (!entry || !studioScope(workspace.snapshot())) return;
    const original = structuredClone(entry);
    const previousLocation = studio.location();
    captureObjectPosition();
    studio.restoreLocation(structuredClone(entry.route), () => {
      if (visibleObjectKey === key && root.activeElement?.matches('#kw-main,.studio-main h1')) restoreObjectPosition(original);
    });
    await navigate(entry.view, { studio:true, previousLocation });
    if (visibleObjectKey === key) {
      Object.assign(entry, { focusAt:original.focusAt, selection:original.selection, scroll:original.scroll });
      restoreObjectPosition(original, true);
      rememberStudioPosition();
    } else if (entry.route.kind === 'document' && !studio.hasDocument()) {
      openObjects.delete(key);
      render();
      toast('此阅读位置已关闭，请从资料重新打开。');
    }
  }

  function objectOrderTools() {
    const list = [...openObjects.values()];
    const rows = list.map((item,index) => {
      const key = esc(encodeURIComponent(item.key)), label = esc(item.label + ' · ' + item.detail);
      return `<li><span title="${label}">${label}</span>
        ${btn('↑','object-shift:before:'+key,`aria-label="前移 ${label}" ${index===0?'disabled':''}`)}
        ${btn('↓','object-shift:after:'+key,`aria-label="后移 ${label}" ${index===list.length-1?'disabled':''}`)}</li>`;
    }).join('');
    return `<details class="kw-order" data-studio-group="object-order" ${openedNavigationGroups.get('object-order')?'open':''}>
      <summary>调整标签顺序</summary><ol>${rows}</ol>${previousOrder ? btn('撤销上次排列','object-order-undo') : ''}</details>`;
  }

  function applyObjectOrder(keys) {
    const ordered = new Map();
    for (const key of keys) if (openObjects.has(key)) ordered.set(key,openObjects.get(key));
    for (const [key,item] of openObjects) if (!ordered.has(key)) ordered.set(key,item);
    openObjects.clear();
    for (const [key,item] of ordered) openObjects.set(key,item);
    render();
  }

  function reorderObject(key, target) {
    if (!openObjects.has(key) || !openObjects.has(target) || key === target) return;
    const order = [...openObjects.keys()];
    previousOrder = [...order];
    const index = order.indexOf(target);
    order.splice(order.indexOf(key),1);
    order.splice(index,0,key);
    applyObjectOrder(order);
    const id = CSS.escape(encodeURIComponent(key));
    focusControl(state.studioMenuOpen ? [`.kw-order [data-action$=":${id}"]:not(:disabled)`,'.kw-order summary'] : `.kw-open-objects [data-action="object-open:${id}"]`);
    toast('已调整本会话的标签顺序');
  }

  function openObjectBar() {
    if (!openObjects.size || authorizationLost || state.asOf) return '';
    const items = [...openObjects].map(([key, item]) => {
      const id = esc(encodeURIComponent(key));
      const title = esc([item.label, item.detail, item.identifier].filter(Boolean).join(' · '));
      const collided = [...openObjects.values()].some(peer => peer.key !== key && peer.label === item.label && peer.detail === item.detail);
      const suffix = collided && item.identifier ? ' · ' + item.identifier.slice(-8) : '';
      return `<div class="kw-object${key === visibleObjectKey ? ' is-current' : ''}" data-object-tab="${id}" draggable="true">
        ${btn(`${svgIcon(item.icon)}<span><b>${esc(item.label)}</b><small>${esc(item.detail + suffix)}</small></span>${item.note ? '<i aria-label="含个人便笺">•</i>' : ''}`, 'object-open:'+id, `title="${title}" ${key === visibleObjectKey ? 'aria-current="true"' : ''}`)}
        ${btn('×','object-close:'+id,`class="kw-object-close" aria-label="关闭标签 ${title}"`)}</div>`;
    });
    return `<nav class="kw-open-objects" aria-label="已打开的对象">${items.join('')}</nav>`;
  }

  function projectWorkbenchFrame(markup, status) {
    trackOpenObject();
    const ideVisible = Boolean(ide && !state.asOf && !authorizationLost && markup.includes('data-ide-surface='));
    const ideState = ide?.state ?? null;
    const navigation = projectNavigation.map(([id, label, icon, views]) => {
      const current = views.includes(state.view);
      return btn(svgIcon(icon) + label, 'navigate:' + id, `class="kw-facet" ${current ? 'aria-current="page"' : ''}`);
    }).join('');
    const extra = studioGroups.map(([key,label,pages]) => {
      const open = pages.some(([id]) => id === state.view) || openedNavigationGroups.get(key);
      return `<details class="studio-navigation-more" data-studio-group="${key}" ${open?'open':''}><summary>${label}</summary>${pages.map(([id,label])=>btn(label,'navigate:'+id,`class="studio-nav-button" ${id===state.view?'aria-current="page"':''}`)).join('')}</details>`;
    }).join('');
    const previous = state.navStack.at(-1);
    const origin = previous?.finder ? '查找结果' : previous?.studioRoute?.kind === 'document' ?
      (previous.studioRoute.bookmark?.page === 'compare' || previous.studioRoute.detail?.includes('↔') ? '依据对照' : '原资料') :
      previous?.studioRoute?.kind === 'work' ? '原工作' : previous?.studioRoute?.kind === 'module' ? '来源模块' : projectNavigationLabel(previous?.view);
    const localReturn = studio.hasDocument() ? 'doc-back' : studio.location()?.execution?.length ? 'execution-back' : '';
    const navModal = state.studioMenuOpen;
    const hasAux = studio.hasAuxiliary();
    const auxModal = hasAux && compactAuxiliary && !navModal;
    const overlay = navModal || auxModal;
    const inert = overlay ? 'inert' : '';
    if (ideVisible && !overlay) {
      return `<a class="kw-skip" href="#kw-main">跳到主内容</a><div class="product studio-product ide-shell desk-product" data-theme="${esc(state.theme)}" data-motion="${ideState.motionOff ? 'off' : 'on'}" role="region" aria-label="项目工作台" ${state.open ? '' : 'hidden'}>
        <canvas class="ide-dynamic-bg" aria-hidden="true"></canvas>
        <main class="main studio-main" id="kw-main" tabindex="-1">${state.error ? '<div class="notice" role="alert">'+esc(state.error)+'</div>' : ''}${markup}</main></div>`;
    }
    const object = openObjects.get(visibleObjectKey);
    const noteToggle = object?.route.kind === 'work' ? btn(svgIcon('records')+'<span>工作便笺</span>','object-note',
      `class="kw-note-tool" aria-label="工作便笺" title="工作便笺" aria-expanded="${object.noteOpen}" aria-controls="kw-note-body"`) : '';
    const noteBody = noteToggle && object.noteOpen ? `<div id="kw-note-body">
      <label for="kw-note-input">我的待办 · ${esc(object.label)}</label><textarea id="kw-note-input" data-object-note maxlength="8000" rows="3" placeholder="记下待核对的样本、问题或下一步">${esc(object.note)}</textarea><small>暂存在本次宿主会话，供切换工作时续写。</small></div>` : '';
    const note = noteBody || (ide && noteToggle) ? `<section class="kw-work-note">${ide ? noteToggle : ''}${noteBody}</section>` : '';
    const menuButton = btn('•••','studio-menu',`class="studio-menu-button" aria-label="更多项目工具" aria-expanded="${navModal}" aria-controls="studio-navigation"`);
    const returnLabel = localReturn ? '返回上一处' : previous ? '返回' + (previous.linkedTaskOrigin ? '原工作' : origin || '上一处') : '返回项目主页';
    const projectLabel = authorizationLost ? '项目工作台' : cleanBusinessTitle(options.hostProject?.name || projectName(), '项目');
    const routeLabel = projectNavigationLabel(state.view) || '项目工作台';
    const backTarget = localReturn ? `data-studio-back="${localReturn}"` : '';
    const backDisabled = !localReturn && !previous && state.view === 'overview';
    return `<a class="kw-skip" href="#kw-main" ${inert}>跳到主内容</a>
      <div class="product studio-product kw-shell-v2 kw-workspace${ide ? ' ide-shell' : ''}" data-theme="${esc(state.theme)}" data-motion="${ideState?.motionOff ? 'off' : 'on'}" ${state.open?'':'hidden'} role="region" aria-label="xiaobai 项目工作台" ${overlay?'data-studio-overlay':''}>
        ${ide ? '<canvas class="ide-dynamic-bg" aria-hidden="true"></canvas>' : ''}
        ${ide ? `<header class="chrome studio-chrome desk-bar" ${inert}>
          <div class="desk-location">
            ${btn('← 返回','nav-back',`class="desk-return" aria-label="${esc(returnLabel)}" title="${esc(returnLabel)}" ${backTarget} ${backDisabled ? 'disabled' : ''}`)}
            <nav aria-label="当前位置">${btn(esc(projectLabel),'navigate:overview',`title="${esc(projectLabel)}"`)}
              <span class="desk-crumb"><i aria-hidden="true">›</i><strong aria-current="page" title="${esc(routeLabel)}">${esc(routeLabel)}</strong></span></nav>
          </div>
          <div class="desk-controls">
            ${btn(svgIcon('search'),'project-find','aria-label="查找项目对象" title="查找项目对象"')}
            ${btn(svgIcon('refresh'),'refresh','aria-label="刷新数据" title="刷新数据"')}
            ${btn(svgIcon(state.theme === 'dark' ? 'moon' : 'sun'),'theme','aria-label="切换明暗主题" title="切换明暗主题"')}
            ${menuButton}
          </div>
        </header>` : `<header class="chrome studio-chrome" ${inert}>
          <div class="studio-identity"><span class="kw-product-name">xiaobai</span>
          ${authorizationLost ? '<strong>项目工作台</strong>' : hostProjectIdentity(options.hostProject,{toolbar:true}) || `<strong>${esc(projectName())}</strong>`}</div>
          <div class="studio-chrome-controls">
            ${btn(svgIcon('search')+'<span>查找对象</span>','project-find','class="studio-search" aria-label="查找项目对象"')}
            <div class="shell-controls">${btn(svgIcon('refresh'),'refresh','aria-label="刷新数据" class="studio-refresh"')}</div>
            ${menuButton}
          </div>
        </header>
        <div class="kw-workspace-switcher" ${inert}><nav class="kw-facets" aria-label="项目分面">${navigation}</nav><div class="kw-object-band">${openObjectBar()}${noteToggle}</div></div>`}
        <div class="body studio-body ${hasAux ? 'studio-with-aux' : 'no-inspector'}">
          ${overlay ? `<div data-action="${navModal ? 'studio-menu' : 'project-studio:aux-close'}" class="studio-navigation-backdrop" aria-hidden="true"></div>` : ''}
          ${navModal ? `<div class="studio-nav-region" role="dialog" aria-modal="true" aria-label="项目工具"><nav class="sidebar studio-navigation studio-navigation-open" id="studio-navigation" aria-label="更多项目工具">
            ${btn('关闭工具','studio-menu','class="text-button studio-close-nav"')}${ide ? openObjectBar() : ''}${extra}
            ${openObjects.size > 1 ? objectOrderTools() : ''}
            <div class="kw-utilities">${ide && !authorizationLost ? hostProjectIdentity(options.hostProject) : ''}
            ${ide && hasHostFullscreen ? '<div class="shell-controls"></div>' : ''}${options.showHostProjectConnection ? btn('管理宿主项目连接','host-project-connection') : ''}
            ${btn('命令面板','workspace-commands')}${btn('主题 · '+esc(themeLabel()),'theme')}${btn('重新读取','refresh')}</div></nav></div>` : ''}
          <main class="main studio-main" id="kw-main" data-object-key="${esc(visibleObjectKey || '')}" tabindex="-1" ${inert}>
            ${!ide && previous && !localReturn ? `<div class="studio-location">${btn('← 返回'+esc(previous.linkedTaskOrigin?'原工作':origin || '上一处'),'nav-back','class="studio-route-back text-button"')}</div>` : ''}
            ${state.error ? `<div class="notice" role="alert">${esc(state.error)}</div>` : ''}
            ${state.asOf ? `<div class="notice">历史水位 #${esc(state.asOf)} · 只读 ${btn('回到当前','history:current')}</div>` : ''}
            <div class="page-enter">${markup}</div>${note}${status ? `<div class="studio-readout">${status}</div>` : ''}
          </main>
          ${hasAux ? `<div class="studio-aux-region" ${auxModal?'role="dialog" aria-modal="true" aria-labelledby="studio-aux-title"':''} ${navModal?'inert':''}>${studio.auxiliaryView()}</div>` : ''}
        </div>
      </div>`;
  }

  function hostProjectOverview() {
    const {data}=workspace.snapshot();
    const goal=data?.goal;
    const tasks=data?.tasks;
    const goalMarkup=goal ? `<h3>${esc(goal.title)}</h3><p>${esc(goal.text)}</p>`
      : `<p class="muted">${data?'尚未读到项目总需求。':'项目记录待核对。'}</p>`;
    const taskStatus=Array.isArray(tasks) ? (tasks.length ? `当前读到 ${tasks.length} 项内核任务。` : '当前读到的工作空间没有内核任务。')
      : '内核任务记录待核对。';
    return `<section class="host-project-overview" aria-labelledby="host-project-overview-title">
      <header class="host-results-heading"><div><h1 id="host-project-overview-title">项目运行总览</h1>${hostProjectIdentity(options.hostProject)}</div></header>
      <div class="host-overview-grid">
        <section><h2>项目目标</h2>${goalMarkup}${btn('查看总需求','navigate:requirements','class="btn"')}</section>
        <section><h2>任务与执行</h2><p>${taskStatus}</p>${btn('查看尝试与验收','navigate:execution','class="btn"')}</section>
        <section><h2>工作区成果</h2><p>查看当前目录的文件、回合来源和历史待办。</p><div class="row">
          ${btn('查看成果与进度','navigate:host-results','class="btn"')}${btn('异常与待核对','navigate:errors','class="btn"')}
        </div></section>
        <section><h2>内核模块</h2><p>查看内核模块目录和依赖关系。</p>${btn('查看内核模块关系','navigate:modules','class="btn"')}</section>
      </div>
    </section>`;
  }

  function showMotion(element, effect) {
    if (!options.contained || document.hidden || !matchMedia('(prefers-reduced-motion: no-preference)').matches || options.isVisible?.() === false || !element) return;
    element.dataset.motion = effect;
  }
  const pulseFactsReader=createPulseFactsReader({query:options.query,onChange:value=>{
    state.pulseFacts=value.coverage?{events:value.events,meta:value.meta,coverage:value.coverage}:null;
    state.pulseFactsLoading=value.status==='loading';state.pulseFactsError=value.error;render();
  }});
  let palette;
  // Phase 0 能力门禁（20261026-phase0-trust-guardrails）：唯一来源 catalog.capabilities；
  // 清单缺失按 unavailable 呈现并注明来源缺失，不伪装可用。
  const capability=key=>resolveCapability(state.capabilities??state.catalog?.capabilities,key);
  // One catalog object for reason-code rendering: the modules snapshot plus the
  // host facts that already exist. It is not a capability negotiation (G2).
  const capabilityCatalog=()=>({...state.catalog,handshake:state.handshake??null,capabilities:state.capabilities??state.catalog?.capabilities??null,workflow:state.workflowConfigured===true,records:state.recordsConfigured===true,configured:state.projects.length>0,lifecycleRecords:Boolean(state.catalog?.lifecycleRecords),conversationStatus:state.gates?'hooks-registered':'not-connected'});
  const gateBlock=(key,label,opts={})=>renderGateBlock(key,label,capability(key),{...opts,btn,esc});
  const selectActiveTask = taskId => {
    const normalized = taskId ? String(taskId) : null;
    state.activeTaskId = normalized;
    state.cognitiveTaskId = normalized;
    if (normalized) {
      state.taskRef = { ...(state.taskRef ?? {}), object_type: 'task', object_id: normalized };
    } else if (!state.preview) {
      state.taskRef = null;
    }
    if (state.workspace) state.workspace.scopeTask = normalized;
  };
  const inspect = target => { state.inspector = target ? {...target} : null; render(); };
  const readEvidence = typeof options.readEvidence === 'function' ? input => {
    if (!state.projectKey) throw new Error('请选择已连接的项目。');
    return options.readEvidence({ ...input, project_key: state.projectKey,
      ...(state.asOf == null ? {} : { as_of_seq: state.asOf }) });
  } : undefined;
  const workspace=createWorkspaceUI({state,render,dialog,closeDialog,toast,capability,gateBlock,selectActiveTask,inspect,options:{...options,readEvidence,navigate,enterModule:id=>{state.selected=id;enterRoute({moduleId:id,tab:'overview'})}}});
  let olderHostResults = null;
  let hostResultsRequest = null;
  const hostDownloads = new Set();
  async function downloadHostResult(file, button) {
    if (!options.downloadHostFile || hostDownloads.has(file.path)) return;
    hostDownloads.add(file.path);
    button.disabled = true;
    try {
      const handedOff = await options.downloadHostFile(file.path);
      if (handedOff === true && !state.disposed) toast('下载已交给浏览器，可在下载列表打开。');
    }
    catch { if (!state.disposed) toast('下载失败，请核对工作区当前文件。'); }
    finally { hostDownloads.delete(file.path); button.disabled = false; }
  }
  function hostResults() {
    if (!options.hostResultPage || state.asOf) return null;
    const snapshot = workspace.snapshot();
    const initial = snapshot.data?.hostResults;
    const older = olderHostResults?.initial === initial ? olderHostResults?.page : null;
    const page = older ?? initial;
    const loading = hostResultsRequest !== null && hostResultsRequest.initial === initial;
    return page ? { ...page, older: Boolean(older), loading,
      stale: snapshot.workspaceRead?.stale === true, filePreview: Boolean(options.openHostFile), fileDownload: Boolean(options.downloadHostFile),
      fileNavigation: Boolean(options.openHostFiles),
      sessionNavigation: Boolean(options.openHostSession) } : null;
  }
  function observeTerminalMotion() {
    if (!projectWorkbench || !options.currentConversationId) return;
    const snapshot = workspace.snapshot();
    if (snapshot.workspaceRead?.stale || !snapshot.data?.hostResults) return;
    const result = snapshot.data.hostResults.items?.find(item => item.sessionId === options.currentConversationId);
    const end = result && Number.isSafeInteger(result.endSeq) ? result.endSeq : -1;
    if (awaitingObservedTerminal && observedSessionEnd != null && end > observedSessionEnd && result) {
      if (['aborted','blocked','interrupted','error','max-tokens'].includes(result.hostState)) {
        freshProblem = { key: JSON.stringify([result.sessionId,end]), until: Date.now() + 15_000 };
      }
      awaitingObservedTerminal = false;
    }
    observedSessionEnd = Math.max(observedSessionEnd ?? -1, end);
  }
  async function loadOlderHostResults() {
    const current = hostResults();
    if (!current?.nextCursor || current.loading) return;
    const generation = state.generation;
    const initial = workspace.snapshot().data?.hostResults;
    const request = { initial };
    hostResultsRequest = request;
    render();
    try {
      const page = await options.hostResultPage(current.nextCursor);
      if (hostResultsRequest === request && !state.disposed && state.generation === generation
        && workspace.snapshot().data?.hostResults === initial) {
        olderHostResults = { initial, page };
      }
    } catch {
      if (hostResultsRequest === request && !state.disposed && state.generation === generation) toast('旧会话成果暂时无法读取');
    } finally {
      if (hostResultsRequest === request) {
        hostResultsRequest = null;
        if (!state.disposed) render();
      }
    }
  }
  selectActiveTask(state.activeTaskId);
  const lifecycle=createLifecycleUI({state,options,render,html:wsHTML});
  const records=createRecordsUI({state,options,render});
  const activityInbox=createActivityInbox({read:options.inbox,changed:render});
  const readVisible = () => !document.hidden && options.isVisible?.() !== false;
  const loadActivityInbox=()=>state.inboxConfigured&&state.view==='board'&&!state.asOf&&!state.preview&&state.open&&readVisible()
    ?activityInbox.load(state.projectKey,state.projectId):null;
  const projectManager=createProjectManager({state,dialog,selectProject,toast,esc,btn,facts});
  const unsub=[]; let toastTimer;
  if (narrowFullscreen) {
    const repaintFullscreen = () => setHostFullscreen(hostFullscreen);
    narrowFullscreen.addEventListener('change',repaintFullscreen);
    unsub.push(()=>narrowFullscreen.removeEventListener('change',repaintFullscreen));
  }
  if (options.contained && typeof ResizeObserver==='function') {
    const observer = new ResizeObserver(([entry])=>{
      const { width, height } = entry.contentRect;
      if (!width) return;
      const modulesChanged=compactModules!==(width<=740);
      compactModules = width<=740;
      const layout = projectShellLayout(width, height);
      const layoutChanged = compactAuxiliary !== layout.compactAuxiliary;
      const wasAuxiliaryModal = Boolean(shell.querySelector('.studio-aux-region[aria-modal=true]'));
      compactAuxiliary = layout.compactAuxiliary;
      if ((projectWorkbench&&layoutChanged) || (modulesChanged&&state.view==='modules'&&!state.route)) {
        render();
        if (!wasAuxiliaryModal && shell.querySelector('.studio-aux-region[aria-modal=true]') &&
            !shell.querySelector('.studio-aux-region')?.contains(root.activeElement)) {
          focusControl('.studio-aux-region h2');
        }
      }
    });
    observer.observe(container);
    unsub.push(()=>observer.disconnect());
  }
  const refresher=createReadRefresher({
    active:()=>!state.preview&&!state.disposed&&state.open&&!state.asOf&&readVisible()&&Boolean(state.projectKey),
    read:fresh=>Promise.all([workspace.load({fresh,active:readVisible}),lifecycle.load(),state.view==='pulse'?loadPulseFacts():null,loadActivityInbox()]),
    backgroundScope: () => {
      if (!ide || !options.workspace || state.route || state.workspace?.route || !shell.querySelector('.ide-app')) return null;
      const { data, workspaceRead } = workspace.snapshot();
      const scope = data?.projectContinuity;
      if (workspaceRead.status === 'forbidden' || scope?.schema !== 'project-continuity/1' ||
          !scope.storeId || !scope.projectId || scope.projectId !== data.projectId ||
          scope.storeId !== data.storeId || scope.asOf !== data.asOf || !/^(0|[1-9]\d{0,18})$/.test(data.asOf)) return null;
      return JSON.stringify([state.generation, state.projectKey, scope.projectId, scope.storeId]);
    },
    readBackground: current => workspace.loadBackground(current),
    hasQueuedRead: workspace.hasQueuedRead,
  });
  const refreshAll=()=>{refresher.request(true);if(state.open&&readVisible())refresh()};
  const visibilityChanged=()=>{setHostVisibility();if(document.hidden){workspace.invalidate();lifecycle.invalidate();state.request++;state.loading=false;pulseFactsReader.invalidate();refresher.sync()}else refreshAll()};
  document.addEventListener('visibilitychange',visibilityChanged);unsub.push(()=>document.removeEventListener('visibilitychange',visibilityChanged));
  // The project surface can override the appearance of its own pane.
  const THEME_MODES=['system','light','dark'];
  const THEME_LABEL={system:'跟随系统',light:'浅色',dark:'深色'};
  const themeMedia=typeof matchMedia==='function'?matchMedia('(prefers-color-scheme: dark)'):null;
  const readPref=key=>{try{return localStorage.getItem(key)}catch{return null}};
  const writePref=(key,value)=>{try{localStorage.setItem(key,value)}catch{/* storage may be disabled */}};
  const themePreferenceKey=projectWorkbench?'kw-studio-theme':'kw-theme';
  const packKey = 'kw-studio-appearance/1';
  let appearancePack = null;
  const storedPack = readPref(packKey);
  if (storedPack) { try { appearancePack = parseAppearancePack(storedPack); } catch { /* Invalid saved appearance uses the built-in palette. */ } }
  function activePresetId() {
    return APPEARANCE_PRESETS.find(preset => JSON.stringify(preset.pack) === JSON.stringify(appearancePack))?.id ?? null;
  }
  function saveAppearancePack(pack) {
    let persisted = true;
    try {
      if (pack) localStorage.setItem(packKey, JSON.stringify(pack));
      else localStorage.removeItem(packKey);
    } catch { persisted = false; }
    appearancePack = pack;
    applyShellPrefs();
    const name = shell.querySelector('[data-personal-pack-name]');
    if (name) name.textContent = pack?.name ?? '内置外观';
    const presetId = activePresetId();
    for (const button of shell.querySelectorAll('[data-appearance-preset]')) {
      button.setAttribute('aria-pressed', String(button.dataset.appearancePreset === presetId));
    }
    syncMascot();
    toast(persisted ? (pack ? '个人外观已应用' : '已恢复内置外观') : '已在此窗口应用，当前浏览器无法保存偏好。');
  }
  let themeMode=options.initialTheme??readPref(themePreferenceKey)??'system';
  if(!THEME_MODES.includes(themeMode))themeMode='system';
  let density=options.initialDensity??readPref('kw-density')??'comfortable';
  if(!['comfortable','compact'].includes(density))density='comfortable';
  let hostThemeMode=options.theme?.getSnapshot?.()??null;
  const hostScheme=()=>hostThemeMode==='light'||hostThemeMode==='dark'?hostThemeMode:null;
  const resolvedTheme=()=>themeMode==='system'?hostScheme()??(themeMedia?.matches?'dark':'light'):themeMode;
  function applyShellPrefs(){
    state.theme=projectWorkbench?resolvedTheme():hostScheme()??resolvedTheme();
    container.setAttribute('data-theme',state.theme);
    const followingHost = hostScheme() && (!projectWorkbench || themeMode==='system');
    container.setAttribute('data-theme-mode',followingHost?'host':themeMode);
    container.setAttribute('data-density',density);
    const desktop = shell.querySelector('.product');
    if (desktop) {
      desktop.dataset.theme = state.theme;
      paintAppearancePack(desktop, appearancePack, state.theme);
    }
  }
  function setAppearance(setting, value) {
    if (setting === 'theme' && THEME_MODES.includes(value)) {
      themeMode = value;
      writePref(themePreferenceKey, value);
    } else if (setting === 'density' && ['comfortable', 'compact'].includes(value)) {
      density = value;
      writePref('kw-density', value);
    } else return;
    applyShellPrefs();
    for (const control of shell.querySelectorAll(`[data-desk-appearance="${setting}"]`)) {
      if (control.tagName === 'SELECT') control.value = value;
      else if (control.tagName === 'BUTTON') control.setAttribute('aria-pressed', String(control.value === value));
    }
    syncMascot();
  }
  function cycleTheme(){
    if(hostScheme()&&!projectWorkbench)return;
    setAppearance('theme',projectWorkbench ? (resolvedTheme()==='light'?'dark':'light') : THEME_MODES[(THEME_MODES.indexOf(themeMode)+1)%THEME_MODES.length]);
    if(state.open)render();
  }
  function toggleDensity(){
    setAppearance('density', density==='compact'?'comfortable':'compact');
    if(state.open)render();
  }
  const themeLabel=()=>projectWorkbench&&themeMode==='system'&&hostScheme()
    ? `跟随宿主（${THEME_LABEL[state.theme]}）` : THEME_LABEL[projectWorkbench?themeMode:hostScheme()??themeMode];
  applyShellPrefs();
  const systemThemeChanged = () => {
    if (!hostScheme() && themeMode === 'system') {
      applyShellPrefs();
      syncMascot();
      if (state.open && !shell.querySelector('.desk-product')) render();
    }
  };
  themeMedia?.addEventListener?.('change', systemThemeChanged);
  unsub.push(() => themeMedia?.removeEventListener?.('change', systemThemeChanged));
  if(options.theme?.subscribe)unsub.push(options.theme.subscribe(()=>{
    hostThemeMode=options.theme.getSnapshot?.()??null;
    applyShellPrefs();
    syncMascot();
    if(state.open && !shell.querySelector('.desk-product'))render();
  }));

  function title(name,sub,actions='') { return `<div class="page-head"><div><div class="eyebrow">${esc(GROUPS.find(g=>g.items.some(i=>i[0]===state.view))?.label??'')}</div><h1>${name}</h1><p>${sub}</p></div><div class="row">${actions}</div></div>`; }
  const go = (label,view) => btn(label,`navigate:${view}`,'class="text-button"');
  const sampleOnly = () => !state.preview || state.projectKey!=='delivery-example';
  function deliveryBadgeCount(){const d=workspace.snapshot().data;return (d?.conversations??[]).filter(c=>c.status==='human').length;}
  function projectionRange(){
    if(state.preview){
      const d=workspace.snapshot().data,seq=state.asOf??d?.asOf??null;
      return seq?{read:String(seq),source:`#1—#${d.asOf}`}:{read:'—',source:'无来源'};
    }
    if(!state.meta&&!state.data)return {read:state.asOf??'—',source:'无来源'};
    return {read:String(state.meta?.as_of_seq??state.asOf??'—'),source:state.meta?.freshness?.state??'未知'};
  }
  const reportedCost = cost => cost?.state==='reported' ? esc(cost.amount) : cost?.state==='deduplicated' ? '已去重' : '未知';
  function unavailable(titleText='此视图尚未接入',detail='当前连接没有提供这类项目资料。可查看模块目录或切换已连接的查询。') { return empty(titleText,detail,go('查看模块目录 →','modules')); }
  const rawData = () => `<details><summary>原始记录</summary><pre class="code-detail">${esc(JSON.stringify(state.data,null,2))}</pre></details>`;
  const selectedProject = () => state.projects.find(p=>p.key===state.projectKey);
  const projectName = () => selectedProject()?.name??state.projectId??'选择项目';
  function projectPicker() {
    dialog('项目空间', `<div class="row spread"><p class="muted">选择要查看的项目</p>${btn('项目管理','project-management','class="btn"')}</div><input aria-label="筛选项目" placeholder="名称或项目 ID"><div data-project-results>${projectList(state.projects,state.projectKey)}</div><div class="modal-note">查看项目不会改变当前对话的任务绑定。</div>`);
    const field=shell.querySelector('.dialog input');field.oninput=()=>{shell.querySelector('[data-project-results]').innerHTML=projectList(state.projects,state.projectKey,field.value)};
  }
  function manageProjects() {projectManager.manage();}
  async function readHandshake() {
    state.handshake = null;
    const { projectKey, generation } = state;
    if (state.preview || !projectKey || typeof options.query !== 'function') return;
    let handshake;
    try {
      const result = await options.query({query:'capabilities.describe',payload:{},project_key:projectKey});
      if (result?.data?.schema === 'capabilities.describe/1' && (!result.project_id || result.project_id === state.projectId)) {
        handshake = result.data;
      }
    } catch { /* Capability availability remains unknown. */ }
    if (!state.disposed && projectKey === state.projectKey && generation === state.generation) {
      state.handshake = handshake ?? null;
      render();
    }
  }
  function selectProject(key) {
    const project=state.projects.find(p=>p.key===key);if(!project)return;
    state.request++;state.generation++;state.projectKey=key;state.projectId=project.projectId;state.taskRef=state.preview&&key==='delivery-example'?structuredClone(SAMPLE.taskRef):null;
    state.navStack=[];state.inspector=null;
    state.traceRef=null;state.traceNode=null;state.traceDetail=null;state.handshake=null;state.moduleVersion={};state.asOf=null;state.data=null;state.meta=null;state.head=state.preview&&key==='delivery-example'?'48':'0';state.route=null;state.error=null;state.loading=false;state.view='overview';
    closeDialog();workspace.reset();selectActiveTask(state.taskRef?.object_id??null);lifecycle.reset();records.reset();activityInbox.reset();pulseFactsReader.invalidate();render();if(state.preview)workspace.load();else { void readHandshake(); refreshAll(); }
  }
  function loadModuleVersion(moduleId){
    state.moduleVersion=state.moduleVersion??{};
    const current=state.moduleVersion[moduleId];
    if(current?.status==='loading')return;
    if(state.preview||typeof options.query!=='function'){state.moduleVersion[moduleId]={status:'preview'};return;}
    state.moduleVersion[moduleId]={status:'loading'};render();
    const request=state.request;
    Promise.resolve().then(()=>options.query({query:'module.describe',payload:{module_id:moduleId},...state.projectKey?{project_key:state.projectKey}:{}})).then(result=>{if(state.disposed||request!==state.request)return;state.moduleVersion[moduleId]={status:'ready',data:result?.data};render();}).catch(error=>{if(state.disposed||request!==state.request)return;state.moduleVersion[moduleId]={status:'error',error:String(error?.message??error)};render();});
  }
  function enterRoute(route) {
    workspace.clearRoute();state.route=route;state.view='modules';state.request++;state.data=null;state.meta=null;state.error=null;state.loading=false;
    if(route.moduleId&&!route.taskId&&!route.attemptId)loadModuleVersion(route.moduleId);
    render();
    if(route.taskId&&!state.preview&&state.taskRef)refresh();
    shell.querySelector('.main').scrollTop=0;
  }
  function inspector(id) {
    const n=state.catalog?.nodes.find(x=>x.node_id===id); const role=ROLES[id];
    const incoming = (state.catalog?.nodes??[]).filter(node => node.depends_on?.includes(id)).map(node => node.node_id);
    const links = ids => ids.map(x => btn(esc(ROLES[x]?.[0]??x), `module:${x}`,
      `class="btn" data-module-control data-module-peer="${esc(x)}"`)).join('');
    return `<aside class="inspector module-inspector" aria-label="所选内核模块">
      <div class="eyebrow">${esc(id)}</div><h2 tabindex="-1">${esc(role?.[0]??id)}</h2><p>${esc(role?.[1]??'')}</p>
      <div class="section-title">${btn('进入模块 →',`enter-module:${id}`,'class="btn primary"')}</div>
      <h3>它依赖</h3><div class="tabs-inline">${links(n?.depends_on??[])||'<span class="muted">目录未列出</span>'}</div>
      <h3>依赖它</h3><div class="tabs-inline">${links(incoming)||'<span class="muted">目录未列出</span>'}</div>
      ${(n?.related_to??[]).length ? `<h3>其他关联</h3><div class="tabs-inline">${links(n.related_to)}</div>` : ''}
      <details><summary>目录信息与实现入口</summary>${facts([['归属',esc(n?.navigation_parent??'项目')],['读取来源','模块文档目录'],['能力类型',n?.node_kind==='workflow'?'文档工作流':n?.node_kind==='aggregate'?'导航分组':'内核模块'],['实现入口',`<code>${esc(role?.[2])}</code>`]])}</details>
      ${compactModules && moduleDisplay()==='list' ? btn('回到模块列表','module-list-return','class="btn"') : ''}
    </aside>`;
  }
  function taskPinBar() {
    return '';
  }
  const HUB_TABS = [
    { id:'pulse', label:'工作台', items:[['pulse','工作台总览'],['board','看板 / 待我决定'],['tasks','任务总表']] },
    { id:'work', label:'任务深度剖析', items:[['conversations','任务全景工作台'],['dispatch','方案与派发'],['execution','尝试与验收'],['compare','同基线候选比较'],['delivery','人工审阅队列'],['current-basis','当前依据 / 架构影响'],['execution-evidence','执行证据 / 方案差异']] },
    { id:'project', label:'项目与架构', items:[['modules','内核模块'],['overview','项目运行总览'],['records','项目记录（L0/L1）'],['requirements','总需求与约束'],['versions','资料与版本历史']] },
    { id:'experience', label:'经验与上下文', items:[['context','上下文预算装配'],['skills','技能库（Skills）'],['knowledge','知识与方法'],['errors','错误与避坑库']] },
    { id:'governance', label:'账本与治理', items:[['lifecycle','生命周期对账'],['events','事件与来源序列'],['trace','证据链追溯'],['outputs','制品与归档'],['recovery','备份与隔离恢复'],['conversation','对话门控演练'],['capabilities','能力与环境诊断']] },
  ];
  function sectionSubnav() {
    if(state.route || state.workspace?.route) return '';
    const hub = HUB_TABS.find(h => h.items.some(([id]) => id === state.view)) ?? HUB_TABS[0];
    return `<nav class="hub-subnav" aria-label="${esc(hub.label)}二级导航"><span class="hub-subnav-title">${esc(hub.label)}</span><div class="hub-subnav-pills">${hub.items.map(([id,label],idx)=>`<button type="button" class="hub-pill ${id===state.view?'active':''}" data-action="navigate:${id}" ${id===state.view?'aria-current="page"':''}><span>${esc(label)}</span></button>`).join('')}</div></nav>`;
  }
  function inspectorPanel() {
    const target=state.inspector;
    if(!target || state.view==='modules' || state.route)return `<aside class="inspector-drawer empty-inspector" hidden aria-hidden="true"></aside>`;
    const d=workspace.snapshot().data??{}, task=(d.tasks??[]).find(item=>item.id===(target.taskId??state.activeTaskId)), req=(d.requirements??[]).find(item=>item.id===target.id), attempt=task?.attempts?.find(item=>item.id===target.id), node=state.catalog?.nodes?.find(item=>item.node_id===target.id);
    const title=target.type==='requirement'?req?.title??target.id:target.type==='module'?ROLES[target.id]?.[0]??target.id:target.type==='attempt'?`尝试 ${target.id}`:target.type==='lineage'?`交接节点 · ${target.id}`:target.type==='agent-bridge'?`Codex / 对话协同 · ${task?.title??target.id}`:target.type==='evidence'?`证据 · ${target.id}`:target.id;
    const rows=target.type==='requirement'?[['引用',`${req?.id??target.id}@${req?.revision??'unknown'}`],['必需',req?.required?'是':'可选'],['状态',req?.status??'unknown'],['验收',req?.check??'unknown'],['任务',task?.id??'unknown']]:target.type==='module'?[['模块',target.id],['职责',ROLES[target.id]?.[1]??'unknown'],['入口',ROLES[target.id]?.[2]??'unknown'],['依赖',node?.depends_on?.join(' · ')??'none']]:target.type==='attempt'?[['任务',task?.id??'unknown'],['方案',attempt?.plan??'unknown'],['执行',attempt?.status??'unknown'],['验收',attempt?.check??'unknown'],['耗时',attempt?.duration??'unknown']]:target.type==='lineage'?[['链路阶段',target.id],['所属任务',task?`${task.id}@${task.revision}`:'unknown'],['当前方案',task?.selectedPlan??'待选'],['候选与人审',`${task?.selectedCandidate??'unknown'} / ${task?.approval?.state??'pending'}`],['来源水位',d.asOf??'unknown']]:target.type==='agent-bridge'?[['精确引用',target.ref??'unknown'],['任务基线',task?`${task.id}@${task.revision}`:'unknown'],['主模块',task?.module??'unknown'],['规则边界','禁止自动重发 unknown 操作']]:[['任务',task?.id??'unknown'],['来源水位',d.asOf??'unknown'],['类型',target.type],['引用',target.id]];
    const detailText=target.type==='requirement'?req?.text??'需求正文未提供':target.type==='module'?ROLES[target.id]?.[1]??'模块详情未提供':target.type==='attempt'?'原始执行回执与证据由 evidence.read / workflow 查询提供。':target.type==='agent-bridge'?target.prompt??`已就绪引用 ${target.ref??''}，可直接粘贴至 Codex 或 Hannes 对话中使用。`:target.type==='lineage'?(`交接节点「${target.id}」保持版本锁与 CAS 水位核验；若上游发生变更，下游产物标记为来源已旧。`) :'保持原始字节与精确来源，不从界面状态推断真实性。';
    const extraActions=target.type==='evidence'&&task?`<button type="button" class="btn" data-action="ws:evidence-modal:${esc(task.id)}:${esc(target.id)}">弹窗预览原始字节</button>`:target.type==='module'?`<button type="button" class="btn" data-action="enter-module:${esc(target.id)}">进入模块详情 →</button>`:'';
    return `<aside class="inspector-drawer hover-surface" aria-label="伴随检视器"><div class="inspector-heading"><div><div class="eyebrow">L3 INSPECTOR / ${esc(target.type)}</div><h2>${esc(title)}</h2></div>${btn('×','inspector-close','aria-label="关闭检视器"')}</div>${facts(rows)}<div class="inspector-preview"><h3>详情与证据</h3><p>${esc(detailText)}</p></div><div class="row" style="margin-top:12px">${extraActions}${task?`<button type="button" class="btn" data-action="ws:task:${esc(task.id)}:overview">回到任务工作台</button>`:''}</div></aside>`;
  }
  function graph(nodes,edges,{width=760,height=420,selected=state.selected,groups=[]}={}) {
    const byId=Object.fromEntries(nodes.map(n=>[n.id,n]));
    const edgePath=(a,b)=>{
      const ay=a.y+a.h/2,by=b.y+b.h/2;
      if(Math.abs(by-ay)<10){const right=b.x>a.x,sx=a.x+(right?a.w:0),tx=b.x+(right?0:b.w),lift=Math.min(36,18+Math.abs(tx-sx)*.035);return `M${sx},${ay} C${sx+(tx-sx)*.34},${ay-lift} ${sx+(tx-sx)*.66},${by-lift} ${tx},${by}`;}
      if(b.y>a.y){const sx=a.x+a.w/2,sy=a.y+a.h,tx=b.x+b.w/2,ty=b.y,gap=Math.max(18,ty-sy);return `M${sx},${sy} C${sx},${sy+gap*.46} ${tx},${ty-gap*.46} ${tx},${ty}`;}
      const right=b.x>a.x,sx=a.x+(right?a.w:0),tx=b.x+(right?0:b.w),lane=right?Math.max(a.x+a.w,b.x+b.w)+22:Math.min(a.x,b.x)-22;return `M${sx},${ay} C${lane},${ay} ${lane},${by} ${tx},${by}`;
    };
    return `<div class="visual module-visual"><div class="graph-tools">${btn('−','zoom:out','aria-label="缩小" data-module-control')}${btn(`${Math.round(state.zoom*100)}%`,'zoom:reset','aria-label="适合画布" data-module-control')}${btn('+','zoom:in','aria-label="放大" data-module-control')}${btn('定位所选','graph-locate','data-module-control')}</div><div class="module-scroll"><svg class="relation-graph" style="inline-size:${state.zoom*100}%" viewBox="0 0 ${width} ${height}" role="group" aria-label="内核模块关系图"><title>内核模块关系图；选择节点后查看所选模块详情</title><defs><marker id="arrow-muted" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6" fill="var(--kw-edge)"/></marker><marker id="arrow-related" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6" fill="var(--kw-accent)"/></marker></defs><g><g class="module-groups" aria-hidden="true">${groups.map(g=>`<rect class="group-band group-${g.id}" x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="14"/><text class="group-label" x="${g.x+14}" y="${g.y+23}">${esc(g.label)}</text>`).join('')}</g><g class="graph-edges">${edges.map(edge=>{const a=byId[edge.from],b=byId[edge.to];if(!a||!b)return '';const related=edge.from===selected||edge.to===selected,direction=b.y>a.y?'down':b.y<a.y?'up':'side';return `<path class="edge ${related?'related':''} edge-${direction}" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}" d="${edgePath(a,b)}" marker-end="url(#arrow-${related?'related':'muted'})"><title>${esc(edge.from)} → ${esc(edge.to)}</title></path>`}).join('')}</g><g class="graph-nodes">${nodes.map((n,index)=>`<g class="node group-${n.group??'root'} ${n.id===selected?'selected':''}" style="--node-index:${index}" data-node="${esc(n.id)}" data-action="${n.action??'module:'+n.id}" role="button" tabindex="0" aria-pressed="${n.id===selected}" aria-label="${esc(n.label)} ${esc(n.id)}"><rect class="node-card" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8"/><rect class="node-marker" x="${n.x}" y="${n.y+12}" width="3" height="${n.h-24}" rx="2"/><text x="${n.x+13}" y="${n.y+23}">${esc(n.label)}</text><text class="minor" x="${n.x+13}" y="${n.y+41}">${esc(n.sub??n.id)}</text><title>${esc(n.label)} · ${esc(n.id)}；选择后查看直接关系</title></g>`).join('')}</g></g></svg></div></div>`;
  }
  function moduleGraph() {
    if(!state.catalog)return empty('正在读取模块目录','');
    const columns=[['K-CORE','K-BOOTSTRAP','K-CONTRACTS','K-RPC','K-BRIDGE','K-ORCHESTRATION'],['K-DESIGN','K-RULES','K-ENVIRONMENT','K-EXECUTION','K-DELIVERY'],['K-DATA','K-STORAGE','K-LEDGER','K-IDENTITY','K-EVIDENCE','K-RECOVERY','K-QUERIES'],['K-EXTENSIONS','K-LEGACY','K-KNOWLEDGE','K-CORPUS','K-RECORDS']];
    const groups=[{id:'core',label:'CORE / 核心用例与调用接口',x:16,y:96,w:386,h:510},{id:'data',label:'DATA / 项目事实与数据',x:418,y:96,w:194,h:586},{id:'extensions',label:'EXTENSIONS / 可选能力',x:628,y:96,w:194,h:440}];
    const nodes=[{id:'K-ROOT',label:'项目内核',sub:'执行流 · 项目事实',group:'root',x:330,y:18,w:180,h:56}];
    const d=workspace.snapshot().data??{},activeTask=(d.tasks??[]).find(t=>t.id===state.activeTaskId);
    columns.forEach((list,c)=>list.forEach((id,r)=>{const source=state.catalog.nodes.find(n=>n.node_id===id),group=c<2?'core':c===2?'data':'extensions',taskCount=(d.tasks??[]).filter(t=>t.module===id).length,isTaskModule=activeTask?.module===id;const colX=[30,218,433,643][c];nodes.push({id,label:ROLES[id]?.[0]??source?.title??id,group,x:colX,y:140+r*74,w:164,h:54,sub:isTaskModule?`${id} ★ 当前任务`:taskCount?`${id} · ${taskCount} 任务`:id})}));
    const key=state.moduleMode==='hierarchy'?'navigation_parent':'depends_on';
    const edges=state.catalog.nodes.flatMap(n=>key==='navigation_parent'?(n[key]?[{from:n[key],to:n.node_id}]:[]):(n[key]??[]).map(d=>({from:n.node_id,to:d})));
    if (moduleDisplay() === 'list') {
      return `<div class="module-list" aria-label="内核模块列表">${nodes.map(n =>
        btn(`<strong>${esc(n.label)}</strong><span class="mono">${esc(n.id)}</span>`, `module:${n.id}`,
          `class="module-list-row" data-module-control aria-pressed="${n.id===state.selected}"`)).join('')}</div>`;
    }
    const visibleEdges = state.moduleScope === 'direct'
      ? edges.filter(edge => edge.from === state.selected || edge.to === state.selected) : edges;
    return graph(nodes,visibleEdges,{width:840,height:710,groups});
  }
  function moduleView() {
    const toggles = (name, action, options, selected) => `<div class="module-switch" role="group" aria-label="${name}">${options.map(([key,label]) =>
      btn(label, `${action}:${key}`, `class="btn" data-module-control aria-pressed="${key===selected}"`)).join('')}</div>`;
    const choose = (state.catalog?.nodes??[]).map(n => `<option value="${esc(n.node_id)}" ${n.node_id===state.selected?'selected':''}>${esc(ROLES[n.node_id]?.[0]??n.title??n.node_id)}</option>`).join('');
    const view = moduleDisplay();
    const display = toggles('呈现','moduledisplay',[['diagram','关系图'],['list','列表']],view);
    const relation = toggles('关系类型','modulemode',[['dependencies','依赖'],['hierarchy','目录归属']],state.moduleMode);
    const scope = toggles('显示范围','modulescope',[['direct','所选关系'],['all','全部关系']],state.moduleScope);
    return `<header class="module-page-head"><h1>内核模块关系</h1><p class="muted">模块目录快照 · ${state.moduleMode==='hierarchy'?'父节点 → 子节点':'使用方 → 依赖方'}</p></header>
      <div class="module-toolbar">${display}${view==='diagram'?relation+scope:''}${choose?`<label>定位模块 <select data-module-select aria-label="定位内核模块">${choose}</select></label>`:''}</div>
      <div class="module-layout"><div class="module-result">${moduleGraph()}<p class="module-source muted">${state.catalog?.nodes?.length??'未知'} 个内核模块 · 目录状态 ${esc(state.catalog?.projection_freshness?.state??'unknown')}</p></div>${inspector(state.selected)}</div>`;
  }
  function locateSelectedModule() {
    shell.querySelector('.module-visual .node.selected')?.scrollIntoView({block:'nearest',inline:'center',behavior:'instant'});
  }

  function traceModuleRelation(peer) {
    const diagram = shell.querySelector('.module-visual');
    if (!diagram) return;
    let found = false;
    for (const edge of diagram.querySelectorAll('.edge')) {
      const {from,to}=edge.dataset;
      const related = peer && ((from===state.selected && to===peer) || (to===state.selected && from===peer));
      edge.classList.toggle('peer-related', Boolean(related));
      if (related) found = true;
    }
    diagram.classList.toggle('trace-peer',found);
  }
  function contextView() {
    const head=title('上下文装配','先保留必需依据，再按预算选取材料。');
    if(sampleOnly())return head+unavailable('上下文清单尚未指定','context.resolve 需要任务、必需版本与预算；它返回来源清单，实际内容由宿主装配。');
    let used=0;const selections=SAMPLE.context.map(([label,tokens,required])=>{const include=required||used+tokens<=state.contextBudget;if(include)used+=tokens;return {label,tokens,required,include}});
    const blocked=used>state.contextBudget;
    return head+`<div class="context-controls"><label for="context-budget">读取预算 <input id="context-budget" type="range" data-input="contextBudget" min="2000" max="8000" step="200" value="${state.contextBudget}"></label><strong class="mono">${state.contextBudget} tokens</strong></div>${blocked?'<div class="notice" role="alert">必需材料超出预算，装配被阻断。</div>':`<div class="row spread"><span>已选 <strong>${used}</strong> tokens</span><span class="muted">示例估算</span></div>`}<div class="budget-bar" role="img" aria-label="上下文预算使用情况">${selections.filter(x=>x.include).map(x=>`<span class="${x.required?'seg-required':'seg-optional'}" style="flex:${x.tokens}" title="${x.label} ${x.tokens} tokens (${x.required?'必需':'可选'})"></span>`).join('')}<span class="empty" style="flex:${Math.max(1,state.contextBudget-used)}" title="剩余容量 ${Math.max(0,state.contextBudget-used)} tokens"></span></div><div class="budget-legend"><span><i class="dot req"></i>必需依据 (${selections.filter(x=>x.include&&x.required).reduce((a,b)=>a+b.tokens,0)} tokens)</span><span><i class="dot opt"></i>可选经验/材料 (${selections.filter(x=>x.include&&!x.required).reduce((a,b)=>a+b.tokens,0)} tokens)</span><span><i class="dot rem"></i>剩余容量 (${Math.max(0,state.contextBudget-used)} tokens)</span></div>${selections.map((x,i)=>`<div class="context-row ${x.include?'':'excluded'}"><div>${String(i+1).padStart(2,'0')} · ${x.label}<small>${x.required?'必需材料':'按优先级选取'}</small></div><code>${x.tokens}</code><span class="context-result">${x.include?(blocked&&x.required?'超出预算':'已选入'):'预算不足'}</span></div>`).join('')}<div class="result-detail">每次装配保留来源版本、摘要、选择和排除原因。</div>`;
  }
  function eventView() {
    const head=title('事件与来源','读取已发生的事实，缺口保持可见。');
    const rows=state.preview?SAMPLE.events:(Array.isArray(state.data)?state.data:state.data?.events??[]).map(e=>[e.commit_seq,e.event_type??e.object_type,e.object_id??e.command_id]);
    return head+`<div class="scope-row"><span>提交序号 ${state.preview?esc(projectionRange().source):esc(state.meta?.as_of_seq??'—')}</span><span>${state.preview?badge('completed'):esc(state.meta?.completeness??'未知')}</span></div>${rows.length?`<div class="timeline">${rows.map(([seq,event,detail])=>`<div class="event"><code>#${esc(seq)}</code><div>${esc(detail)}<small>${esc(event)}</small></div>${btn('查看记录',`event:${seq}`)}</div>`).join('')}</div>`:unavailable('暂无事件','尚未读取到当前来源的事件。')}${eventsPageCursor(state.data,state.meta?.as_of_seq)?btn('继续读取','events-next','class="btn"'):''}`;
  }
  function capabilities() {
    const head=title('能力与环境','按宿主实际声明显示可用范围。');
    const panel=renderCapabilityPanel(capabilityCatalog(),{report:capabilityReport(capabilityCatalog())});
    if(sampleOnly())return head+panel+(state.data?rawData():unavailable('环境报告尚未读取','先选定任务，再读取实测环境。'));
    const reviewCap=capability('delivery.human_review');
    const previewTag='<span class="muted">预览</span>';
    return head+panel+`<div class="notice" role="status" style="display:block"><strong>交互预览 · 未连接实际项目</strong><span style="display:block">下表为示例 provider 状态；真实项目的连接与能力以宿主提供的能力清单为准。</span></div>`+table(['能力','当前状态','运行范围'],[['内核连接',badge('ready')+' '+previewTag,'固定项目与 store（示例）'],['只读查询',badge('ready')+' '+previewTag,'按水位读取（示例）'],['执行器',badge('ready')+' <span class="muted">预览 provider</span>','测试 provider 示例数据；非真实项目连接'],['隔离层级',badge('directory_only'),'独立实际目录'],['取消',badge('cancel_pending'),'请求已记录 ≠ 执行已停止'],['外部交付',badge('ready')+' '+previewTag,'bundle（示例）'],['人工审阅',badge('unavailable'),esc(reviewCap.reason)],['对话 hook',badge('unavailable'),'宿主需显式绑定'],['语料导出','默认关闭','样本审核与独立授权']])+`<div class="section-title"><h2>来源缺口</h2></div><div class="kv-line"><span>事件连续序号</span><span>${esc(projectionRange().source)}</span></div><div class="kv-line"><span>完整性</span>${badge('completed')}</div>`;
  }
  const SCENARIOS={draft:['派发未确认',{phase:'designing',allowedTools:[],allowedCommands:['requirement.save','design.save'],waiting:null,scopeVerified:false,pendingAction:'确认需求与派发依据'}],running:['执行中',{phase:'executing',allowedTools:['write_output'],allowedCommands:['attempt.cancel'],waiting:null,scopeVerified:true,pendingAction:'运行候选检查'}],human:['等待人工审阅',{phase:'approval_pending',allowedTools:[],allowedCommands:['delivery.request'],waiting:'human',scopeVerified:true,pendingAction:null}],unknown:['外部效果未知',{phase:'delivering',allowedTools:[],allowedCommands:['delivery.reconcile'],waiting:'unknown',scopeVerified:true,pendingAction:null}]};
  function conversation() {
    const head=title('对话控制','当前阶段决定可用操作，回合结束保留待办。');
    const scenario=SCENARIOS[state.scenario];
    return head+(state.preview?`<div class="tabs-inline">${Object.entries(SCENARIOS).map(([k,[label]])=>pill(label,`scenario:${k}`,state.scenario===k)).join('')}</div>`:`<div class="notice">${state.gates?'宿主已声明对话绑定。实际约束由可信 hook 和内核共同校验。':'尚未接入对话约束。安装只读面板后，宿主需显式提供可信任务绑定。'}</div>`)+`<div class="section-title"><h2>${state.preview?scenario[0]:'会话与任务绑定'}</h2>${state.preview?'<code>'+scenario[1].phase+'</code>':''}</div>${[['01','回合开始','注入任务与版本','当前项目、需求版本、上下文清单、水位与待办进入本回合。'],['02','工具调用前','检查动作范围','核对阶段、能力与执行目录；未知工具和未纳入范围的写操作被拒绝。'],['03','工具返回后','记录真实结果','已连接的来源采集器关联原始事件、制品与回执；待确认状态分别保留。'],['04','准备结束','核对待办与交接','可执行的缺失步骤提醒一次；人审、未知效果、用户暂停与预算停止直接交接。']].map(([i,t,h,d])=>`<div class="control-step ${state.simulation?.step===i?'active':''}"><span class="index">${i}</span><div><strong>${t}</strong><small>${h}</small></div><p>${d}</p></div>`).join('')}<div class="section-title"><h2>约束观察</h2><span class="muted">${state.preview?'本地交互演练':'读取绑定状态'}</span></div>${state.preview?`<div class="row">${btn('尝试写入输出','simulate:write','class="btn"')}${btn('尝试人工批准','simulate:approve','class="btn"')}${btn('提出结束本回合','simulate:stop','class="btn"')}${btn('读取项目状态','simulate:read','class="btn"')}</div><div class="result-detail" role="status">${esc(state.simulation?.message??'选择一个动作，查看当前阶段的放行或阻断结果。')}</div>`:'<p class="muted">需要宿主可信绑定才能展示实际约束事件。</p>'}<div class="section-title"><h2>持续边界</h2></div><div class="kv-line"><span>对话输入与用户补充</span><span>仍由 Hannes 接收</span></div><div class="kv-line"><span>范围变更</span><span>新草稿与新基线，旧依据保留</span></div><div class="kv-line"><span>结束回复</span><span>不等于项目交付完成</span></div><div class="kv-line"><span>失去连接</span><span>停止新增写操作，读取原键回执</span></div>`;
  }
  function boardBinding(){
    const supplied=typeof options.binding==='function'?options.binding():options.binding;
    if(supplied&&supplied.taskId)return supplied;
    if(state.preview)return {taskId:'report-bundle',taskTitle:'报告交付包（示例）',revision:'r3',preview:true};
    return null;
  }
  function boardContext(project,snapshot){
    return {
      projectId:state.projectId,preview:state.preview,asOf:project?.asOf,
      capability,readerUnavailable:!state.preview&&snapshot?.workspaceRead?.status==='unavailable',
      readerReason:snapshot?.workspaceRead?.reason,
      stale:snapshot?.workspaceRead?.stale===true,
      workflow:{
        available:!state.preview&&!state.asOf&&state.workflowConfigured===true&&options.workflowReadOnly!==true&&typeof options.workflow==='function',
        readOnly:!state.preview&&!state.asOf&&state.workflowConfigured===true&&options.workflowReadOnly===true&&typeof options.workflow==='function',
        reason:options.workflowReadOnly?'此工作台只读':'受信 workflow 服务未注入',
      },
      basisOf:task=>{
        const reqs=(project?.requirements??[]).filter(q=>task.requirementIds?.includes(q.id));
        const versions=[...new Set(reqs.map(q=>q.revision))];
        const plan=(project?.plans??[]).find(p=>p.id===task.selectedPlan);
        return {requirement:versions.join('/')||'unknown',plan:plan?.revision??'unknown'};
      },
      requirements:project?.requirements,
    };
  }
  function inboxItems(){const project=workspace.snapshot().data;return project?deriveInbox(project,boardContext(project,workspace.snapshot())):{items:[],total:0,counts:{}};}
  function boardView(){
    const snapshot=workspace.snapshot(),project=snapshot.data;
    const inbox=state.asOf||state.preview?'':renderActivityInbox(state.inboxConfigured===false
      ? {status:'unavailable',reason:'宿主尚未接入收件箱',items:[],sources:[]} : activityInbox.snapshot());
    if(!project&&(state.preview||snapshot.workspaceRead?.status==='idle'||state.workspace?.loading))return title('看板 / 待我决定','读取项目事实后，按等待方分列。')+empty('正在读取项目事实','工作空间与资料分别读取；本页不回退示例数据。')+inbox;
    return renderBoard({project:project??{tasks:[]},ctx:boardContext(project,snapshot),binding:boardBinding(),filter:state.boardFilter})+inbox;
  }
  function tasksView(){
    const snapshot=workspace.snapshot(),project=snapshot.data;
    if(!project)return title('任务列表','每个任务一行：阶段、阻塞、未知数与最后变化。')+empty('任务尚未接入','宿主提供 project 工作空间后显示；不回退示例数据。');
    const ctx=boardContext(project,snapshot);
    return title('任务列表','每个任务一行：阶段、阻塞、未知数与最后变化。')+renderTaskList({project,ctx:{derive:task=>deriveNextAction(task,ctx)}});
  }
  function pulseView(){
    const snapshot=workspace.snapshot(),project=snapshot.data;
    const observedAt=project?.observedAt??state.meta?.last_event_at??state.meta?.as_of_time??'';
    const factsStatus=state.preview?'preview':pulseFactsReader.snapshot().status;
    return renderPulse({
      project,
      preview:state.preview,
      inbox:inboxItems(),
      events:state.preview?SAMPLE.events:(state.pulseFacts?.events??[]),
      factsStatus,
      factsCoverage:state.pulseFacts?.coverage,
      projection:projectionRange(),
      capability,
      observedAt:String(observedAt??'').replace('T',' ').slice(0,16),
      emptyProject:state.preview&&state.projectKey!=='delivery-example',
    });
  }
  function content(embedReadout) {
    if (projectWorkbench && authorizationLost) {
      return `<header class="studio-page-head"><h1 tabindex="-1">项目访问需要重新核对</h1></header>
        <p class="notice" role="status">请从 DSH「项目」核对当前会话与工作目录，然后重新读取。</p>
        ${btn('重新读取', 'refresh', 'class="btn"')}`;
    }
    if (projectWorkbench && ide && !state.asOf && !state.route && !state.workspace?.route) {
      const ideView = ide.view(state.view);
      if (ideView !== null) return ideView;
    }
    if (projectWorkbench && !state.asOf && !state.route && !state.workspace?.route) {
      const view = studio.view(state.view, { hasBack: state.navStack.length > 0 });
      if (view !== null) return view;
    }
    if (projectWorkbench && !state.asOf && !state.route && !state.workspace?.route) {
      const {data}=workspace.snapshot();
      const activity=hostActivityText.get(state.hostActivity)??'';
      if (state.view==='project-managed') {
        return `<div class="project-workbench-page"><header class="project-workbench-heading"><h1>受管任务</h1></header>
          ${workspace.view('conversations') ?? ''}${projectWorkbenchActivity(hostResults(),activity)}${projectWorkbenchCollaboration(collaboration)}</div>`;
      }
      if (state.view==='project-kernel') return moduleView();
      if (state.view==='project-technical-capabilities') return capabilities();
      if (state.view==='project-managed-impact') return `<div class="project-workbench-page"><header class="project-workbench-heading"><h1>受管版本影响</h1></header>
        ${state.managedImpact && !managedImpacts(data).some(item => managedImpactKey(item) === state.managedImpact) ?
          '<p class="notice" role="status">该项受管影响不在本次读取范围。可返回原列表，或重新读取当前范围。</p>' : ''}
        ${projectWorkbenchRelations(data,continuityReady(),state.managedImpact)}</div>`;
      if (state.view==='project-library') {
        return `<div class="project-workbench-page">
          ${projectWorkbenchLearning({ ...learning, status: options.projectLearning ? learning.status : 'unavailable',
            sessionNavigation: learning.status==='ready' && Boolean(options.openHostSession),
            canRefresh: Boolean(options.projectLearning?.read), canReadMethods: Boolean(options.library) && !options.errorLibraryOnly,
            expectedScope: learningContext()?.scope ?? null,
            writeScopeCurrent: options.isProjectWriteScopeCurrent?.() !== false, sources: embedReadout?.() })}
          ${options.library && !options.errorLibraryOnly ? workspace.view('knowledge')??'' : ''}</div>`;
      }
    }
    if(state.view==='host-results') {
      const message=hostActivityText.get(state.hostActivity)??'';
      const actions = `<div class="host-project-details">${btn('查看项目详情','navigate:overview','class="btn"')}${btn('异常与待核对','navigate:errors','class="btn"')}</div>`;
      const canAttach=projectWorkbench&&continuityReady()&&tasksForSourceLink().length>0;
      return `${studio?.outcomesView() ?? ''}<div role="status" class="host-run-status atlas-session-state" data-host-activity
        ${message?'':'hidden'} ${state.hostActivity==='running'&&options.isVisible?.()!==false&&!document.hidden?'data-atlas-running':''}>${message}</div>${hostResultSection(hostResults(), projectWorkbench?undefined:options.hostProject, { actions, canAttach })}`;
    }
    if(state.view==='pulse')return pulseView();
    if(state.view==='board')return boardView();
    if(state.view==='tasks')return tasksView();
    if(state.view==='overview' && hasResultHome && !state.asOf)return hostProjectOverview();
    if(state.view==='records')return records.view();
    if(state.view==='current-basis')return currentBasisView(workspace.snapshot(),state.catalog,{
      taskId:state.cognitiveTaskId,requestedAsOf:state.asOf,currentConversationId:options.currentConversationId,
      hostResults:hasResultHome?null:hostResults(),
    });
    if(state.view==='execution-evidence')return executionEvidenceView(workspace.snapshot(),{taskId:state.cognitiveTaskId,leftPlanId:state.cognitiveLeftPlanId,rightPlanId:state.cognitiveRightPlanId,requestedAsOf:state.asOf,sessionNavigation:!state.asOf&&Boolean(options.openHostSession)});
    if (state.view==='errors' && hasResultHome && !state.workspace?.route && !state.asOf) {
      if (projectWorkbench) {
        const source=workspace.snapshot().workspaceRead;
        return projectIssuesView({ page: hostResults(), pending: source?.status==='loading', lastRead: source?.lastSuccessAt,
          historical: options.library ? workspace.view('errors') : '', currentSessionId: options.currentConversationId,
          works: workspace.snapshot().data?.projectContinuity?.works });
      }
      const attention = hostResultSection(hostResults(), projectWorkbench?undefined:options.hostProject, { attention: true });
      return attention + `<section class="historical-errors" aria-label="历史错误库">${workspace.view('errors')??''}</section>`;
    }
    if(state.route)return explorerContent(state);
    if(state.view==='lifecycle')return lifecycle.view();
    const rich=workspace.view(state.view);if(rich!==null)return rich;
    if(state.preview&&state.projectKey!=='delivery-example'&&state.view!=='modules')return title(LABELS[state.view],'空白项目')+empty('暂无项目记录','此示例项目没有执行记录。可查看模块目录或切换项目。')+`<div class="row" style="margin-top:8px">${btn('连接项目','project-picker','class="btn"')}${btn('项目管理 / 新建','project-management','class="btn"')}${btn('查看模块目录','navigate:modules','class="btn"')}</div><p class="muted" style="margin-top:8px">对话由宿主登记后出现在工作区；预览不创建真实项目（能力清单：project.create = preview）。</p>`;
    const views={modules:moduleView,events:eventView,context:contextView,conversation,capabilities};
    return views[state.view]?.()??'';
  }
  function studioScope(read) {
    const data = read.data?.projectContinuity;
    if (read.workspaceRead?.status !== 'available' || read.workspaceRead.stale ||
        !data?.projectId || !data?.storeId) return null;
    return { projectId: data.projectId, storeId: data.storeId };
  }

  function equalStudioScope(left, right) {
    return Boolean(left && right && left.projectId === right.projectId && left.storeId === right.storeId);
  }

  function canRestoreStudioRoute(route, data) {
    if (!route) return true;
    if (route.kind === 'document') return Boolean(route.bookmark && studio.canRestoreDocument?.(route.bookmark));
    if (route.kind === 'directory') return true;
    if (route.kind === 'execution-index') return ['active', 'decision', 'formal', 'closed'].includes(route.filter) &&
      typeof route.search === 'string' && [...route.search].length <= 160;
    if (route.kind === 'work') return data.works?.some(row => row.id === route.id) ||
      Boolean(options.readProjectDirectory && route.workRef?.object_type === 'project_work' &&
        route.workRef.project_id === data.projectId && route.workRef.object_id === route.id && /^[0-9a-f]{64}$/.test(route.workRef.digest));
    if (route.kind === 'module' || route.kind === 'relations') {
      return data.businessModules?.some(row => row.id === route.id) || (route.kind === 'module' &&
        Boolean(options.readProjectDirectory) && equalStudioScope(route.groupScope, data) &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(route.id) && /^\d{1,19}$/.test(route.asOf));
    }
    return false;
  }

  function documentBookmarkLocation(location) {
    if (!location?.bookmark) return null;
    const {kind, id, bookmark, origin} = location;
    // Reopen exact references on remount. Reader tokens belong to the live panel instance.
    const owner = origin ? {kind:origin.kind, id:origin.id, tab:origin.tab, workRef:origin.workRef,
      groupScope:origin.groupScope, asOf:origin.asOf} : null;
    return {kind, id, bookmark, origin:owner, detail:location.detail};
  }

  function rememberStudioPosition() {
    if (!options.workLocation || !studio || !initialWorkRestored || !readVisible() ||
        state.asOf || state.route || state.workspace?.route || state.disposed || authorizationLost) return;
    const scope = studioScope(workspace.snapshot());
    if (!scope || !projectPages.has(state.view)) return;
    if (ide) {
      const scene = ide.rememberScene();
      if (scene) options.workLocation.set({ ...scope, scene: structuredClone(scene) });
      return;
    }
    const location = studio.location();
    const owningRoute = location?.kind === 'document' ? documentBookmarkLocation(location) ?? location.origin : location;
    const route = owningRoute?.kind === 'work' ? studio.rememberWork() : owningRoute;
    const focused = root.activeElement;
    const main = shell.querySelector('.studio-main');
    const navStack = state.navStack.filter(entry => projectPages.has(entry.view) && !entry.route && !entry.linkedTaskOrigin && entry.studioRoute?.kind !== 'document')
      .slice(-20).map(({ view, studioRoute, returnAction, scroll }) => ({ view, studioRoute, returnAction, scroll }));
    const objects = [];
    for (const entry of openObjects.values()) {
      if (entry.route.kind !== 'document') objects.push(entry);
      else {
        const pinned = documentBookmarkLocation(entry.route);
        if (pinned) objects.push({key:entry.key, view:entry.view, route:pinned, scroll:entry.scroll,
          label:pinned.detail || '固定版本', detail:'资料', icon:'book'});
      }
    }
    options.workLocation.set(structuredClone({ ...scope, view: state.view, route, navStack, scroll: main?.scrollTop ?? 0,
      focus: main?.contains(focused) ? focused.dataset.action : undefined,
      objects, notes: [...closedNotes],
      surfacePositions: [...surfacePositions], personal: studio.snapshotPersonalState?.(root.activeElement) }));
  }

  function restoreStudioPosition(saved, read) {
    if (!equalStudioScope(saved, studioScope(read)) || !projectPages.has(saved.view)) return false;
    const data = read.data.projectContinuity;
    const route = saved.view === 'conversations' && saved.route?.id && !saved.route.kind
      ? studio.rememberedWork(saved.route) : saved.route;
    if ((saved.route && !route) || !canRestoreStudioRoute(route, data)) return false;
    state.view = saved.view;
    studio.restoreLocation(route ?? null);
    state.navStack = (saved.navStack ?? []).filter(entry => projectPages.has(entry.view) &&
      canRestoreStudioRoute(entry.studioRoute, data));
    return true;
  }

  function clearStudioScope() {
    draggedObject = null;
    previousOrder = null;
    executionPositions.clear();
    renderedExecutionOwner = null;
    openObjects.clear();
    closedNotes.clear();
    surfacePositions.clear();
    personalStateLoaded = false;
    visibleObjectKey = null;
    options.workLocation?.set(null);
    state.generation++;
    state.request++;
    Object.assign(state, { view: 'overview', route: null, data: null, meta: null, navStack: [], inspector: null,
      taskRef: null, traceRef: null, traceDetail: null, selected: null, activeTaskId: null, studioMenuOpen: false, asOf: null,
      managedImpact: null });
    olderHostResults = null;
    hostResultsRequest = null;
    Object.assign(learning, emptyLearning());
    palette?.close();
    closeDialog();
    studio.dispose();
    studio = createStudioForScope();
    ide?.reset();
    records.reset();
    lifecycle.reset();
    activityInbox.reset();
    pulseFactsReader.invalidate();
  }

  function readerSelection() { return root.getSelection?.() ?? document.getSelection?.(); }
  function captureReaderSelection() {
    const reader = shell.querySelector('.studio-main .studio-document-reader');
    if (reader) studio?.captureSelection(readerSelection(), reader);
  }
  function readerPointerDown(event) {
    if (event.button === 0 && !event.shiftKey &&
        event.target.closest?.('.studio-document-reader [data-document-segment]')) {
      studio?.clearReaderSelection();
    } else captureReaderSelection();
  }
  document.addEventListener('selectionchange', captureReaderSelection);
  shell.addEventListener('pointerdown', readerPointerDown, true);
  unsub.push(() => {
    document.removeEventListener('selectionchange', captureReaderSelection);
    shell.removeEventListener('pointerdown', readerPointerDown, true);
  });

  function render() {
    if(state.disposed)return;
    const previousStudioScope = activeStudioScope;
    const previousObject = visibleObjectKey;
    const previousTabScroll = shell.querySelector('.kw-open-objects')?.scrollLeft ?? 0;
    const noteFocused = root.activeElement?.matches('[data-object-note]');
    captureObjectPosition();
    captureReaderSelection();
    const read = workspace.snapshot();
    if (whaleDock) {
      container.toggleAttribute('data-whale-dock', state.open);
      whale?.setDock(state.open ? whaleDock : null);
    }
    let restoredPosition;
    let newlyForbidden = false;
    if (studio) {
      const scope = studioScope(read);
      newlyForbidden = read.workspaceRead?.status === 'forbidden' && !authorizationLost;
      authorizationLost = read.workspaceRead?.status === 'forbidden';
      if (newlyForbidden || (scope && activeStudioScope && !equalStudioScope(scope, activeStudioScope))) {
        activeStudioScope = scope;
        initialWorkRestored = false;
        clearStudioScope();
      } else if (scope) activeStudioScope = scope;
    }
    if (ide && !initialWorkRestored && studioScope(read)) {
      initialWorkRestored = true;
      if (state.view === 'overview' && !state.navStack.length && !state.asOf) {
        const stored = options.workLocation?.get();
        const saved = equalStudioScope(stored, studioScope(read)) ? stored : null;
        ide.restoreHomeWork(saved);
        if (options.restoreWorkLocation === true || ide.hasRetainedReply(saved)) {
          const surface = ide.resumeScene(saved, options.currentConversationId);
          if (surface) state.view = surface;
        }
      }
    }
    if (studio && !ide && !initialWorkRestored && read.workspaceRead?.status === 'available' && !read.workspaceRead.stale) {
      initialWorkRestored = true;
      const session = options.workLocation?.get();
      if (equalStudioScope(session, studioScope(read))) {
        for (const entry of session.objects ?? []) {
          if (projectPages.has(entry.view) && canRestoreStudioRoute(entry.route, read.data.projectContinuity)) openObjects.set(entry.key, structuredClone(entry));
        }
        for (const [key, note] of session.notes ?? []) closedNotes.set(key, note);
        for (const [view, position] of session.surfacePositions ?? []) surfacePositions.set(view, position);
      }
      if (state.view === 'overview' && !state.navStack.length && !state.asOf && options.restoreWorkLocation !== false) {
        const saved = options.workLocation?.get();
        if (restoreStudioPosition(saved, read)) restoredPosition = saved;
        else {
          const rememberedWork = studio.rememberedWork(saved);
          const initialWork = rememberedWork ?? studio.locationForSession(options.currentConversationId);
          if (initialWork) {
            studio.restoreLocation(initialWork);
            state.navStack.push({ view: rememberedWork ? 'conversations' : 'overview', studioRoute: null, scroll: 0 });
            state.view = 'conversations';
          }
        }
      }
      if (['conversations', 'project-library', 'capabilities'].includes(state.view) && learning.status === 'idle') {
        queueMicrotask(readProjectLearning);
      }
    }
    if (initialWorkRestored && !personalStateLoaded && studioScope(read)) {
      personalStateLoaded = true;
      const saved = options.workLocation?.get();
      if (equalStudioScope(saved, studioScope(read))) studio?.restorePersonalState?.(saved.personal);
    }
    observeTerminalMotion();
    const route = state.route ?? state.workspace?.route;
    const studioLocation = studio?.location();
    const routeKey = JSON.stringify([state.view, route?.type, route?.id, route?.moduleId, route?.taskId, route?.attemptId, studioLocation?.kind, studioLocation?.id]);
    const viewKey = JSON.stringify([routeKey, route?.tab, studioLocation?.tab]);
    const routeChanged = displayedRoute !== undefined && displayedRoute !== routeKey;
    const resultHome=state.view==='host-results';
    shell.toggleAttribute('data-host-result-home',resultHome&&!projectWorkbench);
    const activeModal = shell.querySelector('.dialog-backdrop');
    const modalFocus = activeModal?.contains(root.activeElement) ? root.activeElement : null;
    const modalScroller = activeModal?.querySelector('.dialog-body');
    const modalScroll = modalScroller?.scrollTop ?? 0;
    const mainScroll = shell.querySelector('.main')?.scrollTop ?? 0;
    const oldExecution = shell.querySelector('[data-execution-location]');
    const oldExecutionKey = oldExecution?.dataset.executionLocation;
    if (oldExecutionKey && oldExecution.dataset.executionRead === 'ready' && renderedExecutionOwner === studio) {
      const controls = [...oldExecution.querySelectorAll('details[data-execution-disclosure]')];
      if (controls.length) {
        const active = root.activeElement;
        const focusedSummary = active?.matches('summary') ? active.parentElement.dataset.executionDisclosure : null;
        executionPositions.delete(oldExecutionKey);
        executionPositions.set(oldExecutionKey, { scroll: mainScroll, focusedSummary,
          expanded: new Map(controls.map(item => [item.dataset.executionDisclosure, item.open])) });
        if (executionPositions.size > 64) executionPositions.delete(executionPositions.keys().next().value);
      }
    }
    const inlineReader = state.view === 'modules' && studioLocation?.kind === 'document' &&
      studioLocation.origin?.kind === 'module';
    const groupRoute = inlineReader ? studioLocation.origin : studioLocation;
    const readingContext = state.view === 'modules' && groupRoute?.kind === 'module' ?
      JSON.stringify([groupRoute.groupScope, groupRoute.id, groupRoute.tab, groupRoute.workId]) : null;
    let returnScroll;
    if (inlineReader && moduleReaderOrigin?.context !== readingContext) {
      moduleReaderOrigin = { context: readingContext, scroll: mainScroll };
    } else if (!inlineReader && moduleReaderOrigin) {
      if (moduleReaderOrigin.context === readingContext) returnScroll = moduleReaderOrigin.scroll;
      moduleReaderOrigin = null;
    }
    const focused=root.activeElement,field=focused?.dataset?.wsInput?'data-ws-input':focused?.dataset?.input?'data-input':
      focused?.hasAttribute('data-module-work-note')?'data-module-work-note':null;
    const focusedAtlasAnchor = focused?.dataset?.atlasFocus;
    const focusedProvenance = focused?.matches?.('summary, .knowledge-use-heading h5') &&
      focused.closest('[data-learning-record], [data-source-record^="issue-"], .knowledge-learning [data-source-record]');
    const provenanceFocus = focusedProvenance?.dataset?.learningRecord ?
      `[data-learning-record="${CSS.escape(focusedProvenance.dataset.learningRecord)}"]` :
      focusedProvenance?.dataset?.sourceRecord ? `[data-source-record="${CSS.escape(focusedProvenance.dataset.sourceRecord)}"]` : null;
    const focusedPageTitle = focused?.matches?.('.studio-page-head h1');
    const focusedMain = focused?.id === 'kw-main';
    const focusedFullscreen = focused?.dataset?.action === 'host-fullscreen';
    const studioRegions = ['.studio-chrome', '.kw-workspace-switcher', '.studio-navigation', '.studio-main'];
    const focusedStudioRegion = focused?.dataset?.action && studioRegions.find(region => focused.closest(region));
    const previousAuxiliary = projectWorkbench ? shell.querySelector('.studio-aux-region') : null;
    const auxiliaryPanel = previousAuxiliary?.querySelector('[data-atlas-aux-key]');
    const auxiliaryFocus = auxiliaryPanel?.contains(focused) ? focused : null;
    const auxiliaryScroll = auxiliaryPanel?.querySelector('.studio-aux-content')?.scrollTop ?? 0;
    const auxiliaryDisclosures = [...(auxiliaryPanel?.querySelectorAll('details[open][data-studio-disclosure]') ?? [])];
    const navigationGroup = focused?.matches?.('.studio-navigation-more > summary') ? focused.parentElement.dataset.studioGroup : null;
    const hostProject = shell.querySelector('.host-project-identity');
    const projectOpen = hostProject?.open;
    const projectFocused = hostProject?.contains(focused);
    const moduleTrigger = focused?.hasAttribute('data-module-control') ? focused.dataset.action : null;
    const diagramOffset = shell.querySelector('.module-scroll')?.scrollLeft ?? 0;
    const focusedNode = focused?.dataset?.node;
    const moduleSelectFocused = focused?.hasAttribute('data-module-select');
    const focusedRouteControl = focused?.hasAttribute('data-route-focus') ? focused.dataset.action : null;
    const openedErrors = new Set([...shell.querySelectorAll('details[data-source-record][open]')].map(details=>details.dataset.sourceRecord));
    const focusedError = focused?.dataset?.errorPreview !== undefined ? focused.parentElement.dataset.sourceRecord : null;
    const focusedTask=focused?.matches?.('.task-head h1')?focused.closest('.task-head').dataset.taskHead:null;
    const editing=field&&!modalFocus?{field,key:focused.getAttribute(field),start:focused.selectionStart,end:focused.selectionEnd,direction:focused.selectionDirection}:null;
    const studioInput = focused?.closest?.('[data-studio-form]');
    const studioField = studioInput && focused.name ? {
      form: studioInput.dataset.studioForm, module: focused.closest('[data-studio-module]')?.dataset.studioModule,
      name: focused.name, start: focused.selectionStart, end: focused.selectionEnd, direction: focused.selectionDirection,
    } : null;
    const group=GROUPS.find(g=>g.items.some(i=>i[0]===state.view));
    const inboxTotal=inboxItems().total;
    const mobileGroups={pulse:['pulse'],board:['board'],tasks:['tasks'],modules:['modules','overview','records','requirements','versions'],lifecycle:['lifecycle','events','trace','outputs','recovery','conversation','capabilities']};
    const mobileActive=id=>mobileGroups[id].includes(state.view);
    if (projectWorkbench) {
      const stage = shell.querySelector('[data-entry-loading] > div');
      const stageVisible = stage && getComputedStyle(stage).visibility === 'visible';
      const previousSheet = state.view === 'overview' && equalStudioScope(previousStudioScope, studioScope(read))
        ? shell.querySelector('.desk-first-sheet:not(.has-intake)') : null;
      let readout = workspace.status({ compact: !state.asOf });
      const markup = content(() => {
        const embedded = readout;
        readout = '';
        return embedded;
      });
      replaceWorkbenchMarkup(shell, projectWorkbenchFrame(markup, readout));
      if (previousSheet) {
        const sheet = shell.querySelector('.desk-first-sheet:not(.has-intake)');
        for (const selector of ['.desk-manual-intake', '.desk-scan-scope']) {
          const prior = previousSheet.querySelector(selector);
          const next = sheet?.querySelector(selector);
          if (!prior || !next) continue;
          next.open = prior.open;
          if (prior.querySelector('summary') === focused) next.querySelector('summary')?.focus({ preventScroll: true });
        }
        const checked = new Set([...previousSheet.querySelectorAll('[data-scan-entry]:checked')].map(input => input.value));
        for (const input of sheet?.querySelectorAll('[data-scan-entry]') ?? []) {
          input.checked = checked.has(input.value);
          if (focused?.matches('[data-scan-entry]') && focused.value === input.value) input.focus({ preventScroll: true });
        }
      }
      if (stageVisible && read.data) showMotion(shell.querySelector('[data-surface="home"]'), 'entry-ready');
    }
    else shell.innerHTML = `<a class="kw-skip" href="#kw-main">跳到主内容</a>${!state.open?btn('<span class="mark" aria-hidden="true">x</span> xiaobai <span class="tag">'+(state.preview?'交互预览':'项目')+'</span>','open','class="launcher" aria-label="打开 xiaobai 工作台"'):''}<div class="product" ${state.open?'':'hidden'} role="region" aria-label="xiaobai 工作台"><div class="ambient-field" aria-hidden="true"><div class="particle-field">${Array.from({length:16},(_,i)=>`<span style="--p:${i};--x:${(i*37)%100}%;--y:${(i*53)%100}%;--s:${8+(i%5)}px;--d:${7+(i%5)}s"></span>`).join('')}</div></div><header class="chrome"><div class="brand"><span class="chrome-title">xiaobai</span></div><div class="chrome-meta">${btn(esc(projectName()),'project-picker',`class="mobile-project" aria-label="切换项目：${esc(projectName())}"`)}<button type="button" class="command-trigger" data-action="palette" aria-label="打开命令面板（Ctrl 或 Command 加 K）"><span class="command-glyph" aria-hidden="true">${svgIcon('search')}</span><span class="command-text">搜索视图、记录或操作</span><kbd class="command-kbd">${(navigator.platform||'').toLowerCase().includes('mac')?'⌘K':'Ctrl K'}</kbd></button><span class="connection-label">${state.preview?'交互预览':state.loading?'读取中':state.error?'读取失败':state.projectKey?'只读项目':'未选择项目'}</span><div class="shell-controls">${btn(svgIcon(state.theme==='dark'?'moon':themeMode==='system'?'theme':'sun'),'theme',`aria-label="主题：${themeLabel()}（点击切换）" class="optional"`)}${btn(svgIcon('refresh'),'refresh','aria-label="刷新数据"')}${btn(svgIcon('close'),'close','aria-label="关闭 xiaobai 工作台"')}</div></div></header><div class="body ${state.inspector&&state.view!=='modules'&&!state.route?'has-inspector':'no-inspector'}"><nav class="sidebar" aria-label="工作台导航"><button class="project-switch" data-action="project-picker"><span>${esc(projectName())}<small class="muted" style="display:block">点击切换项目空间</small></span><span>⌄</span></button><div class="nav-group primary-nav"><div class="nav-label">工作区</div>${[['pulse','工作台总览','pulse',['pulse','board','tasks']],['conversations','任务与执行','conversations',['conversations','dispatch','execution','compare','delivery','current-basis','execution-evidence']],['modules','项目与架构','modules',['modules','overview','records','requirements','versions']],['context','经验与上下文','context',['context','skills','knowledge','errors']],['lifecycle','账本与治理','lifecycle',['lifecycle','events','trace','outputs','recovery','conversation','capabilities']]].map(([id,label,icon,groupIds])=>{const isCurrent=groupIds.includes(state.view);const count=id==='pulse'&&inboxTotal?inboxTotal:id==='conversations'&&deliveryBadgeCount()?deliveryBadgeCount():0;return `<button class="nav-item primary-item ${isCurrent?'hub-active':''}" data-action="navigate:${id}" ${id===state.view?'aria-current="page"':''}><span class="nav-icon" aria-hidden="true">${svgIcon(icon)}</span><span class="nav-text">${label}</span>${count?`<span class="count">${count}</span>`:''}</button>`;}).join('')}</div><div class="sr-nav-index" hidden aria-hidden="true">${GROUPS.map(g=>g.items.filter(([id])=>!['pulse','board','conversations','modules','context','lifecycle'].includes(id)).map(([id,label])=>`<button class="nav-item" data-action="navigate:${id}">${label}</button>`).join('')).join('')}</div><div class="sidebar-note">${state.preview?'示例数据 · 测试项目':'项目事实 · 精确版本'}<br>v0.4.0 / ${state.gates?'门控已注册 · 绑定待核实':'对话约束未接入'}<br><span>${themeLabel()} · ${density==='compact'?'紧凑密度':'舒适密度'}</span></div></nav><main class="main" id="kw-main" tabindex="-1">    <div class="breadcrumbs">${state.navStack.length?btn('← 返回','nav-back','class="text-button"'):''}${btn(esc(projectName()),'project-picker')}<span>/</span><span>${esc(group?.label)}</span><span>/</span><strong>${LABELS[state.view]}</strong></div>${sectionSubnav()}${taskPinBar()}${explorerBreadcrumbs(state)}${state.preview?'<div class="notice" style="margin-bottom:22px"><span>交互预览 · 示例记录</span><span>未连接实际项目</span></div>':state.error?`<div class="notice" role="alert">${esc(state.error)}</div>`:''}${workspace.status({compact:Boolean(options.hostResultPage) && !state.asOf})}${state.asOf?`<div class="notice">历史水位 #${esc(state.asOf)} · 只读 ${btn('回到当前','history:current')}</div>`:''}<div class="page-enter">    ${content()}</div></main>${inspectorPanel()}</div><nav class="mobile-tabs" aria-label="移动端工作区">${[['pulse','总览','pulse'],['board','看板','board'],['tasks','任务','tasks'],['modules','项目','modules'],['lifecycle','账本','ledger']].map(([id,label,icon])=>`<button type="button" class="mobile-tab ${mobileActive(id)?'active':''}" data-action="navigate:${id}" ${mobileActive(id)?'aria-current="page"':''}><span class="mobile-tab-icon" aria-hidden="true">${svgIcon(icon)}</span><small>${label}</small></button>`).join('')}</nav><footer class="footer"><div class="row"><span>${state.preview?'测试数据':'项目账本'}</span><span>读取 #${esc(projectionRange().read)}</span><span class="meta-secondary">完整性 ${state.preview&&!workspace.snapshot().data?'未知':state.preview?'示例完整':esc(state.meta?.completeness??'未知')}</span><span class="meta-secondary">来源 ${esc(projectionRange().source)}</span></div><div>${btn('历史水位','history','style="padding:0;font-size:10px"')} <span class="meta-secondary">· ${state.preview?'PREVIEW':esc(state.catalog?.updated_at??'')}</span></div></footer></div>`;
    paintAppearancePack(shell.querySelector('.product'), appearancePack, state.theme);
    const noteEditor = shell.querySelector('.kw-work-note');
    if (noteEditor) {
      const heading = shell.querySelector('.studio-main .page-enter h1');
      (heading?.closest('header') || heading)?.after(noteEditor);
    }
    const objectBar = shell.querySelector('.kw-open-objects');
    if (objectBar) {
      objectBar.scrollLeft = previousTabScroll;
      if (visibleObjectKey !== previousObject) {
        const tab = objectBar.querySelector('.is-current');
        if (tab) {
          const left = tab.getBoundingClientRect().left - objectBar.getBoundingClientRect().left;
          objectBar.scrollLeft += left < 0 ? left : Math.max(0, left + tab.offsetWidth - objectBar.clientWidth);
        }
      }
    }
    if (hasResultHome && !projectWorkbench && !resultHome) {
      shell.querySelector('.shell-controls')?.insertAdjacentHTML('afterbegin',btn('成果与进度','navigate:host-results','class="return-host-results"'));
    }
    if (hasHostFullscreen) {
      shell.querySelector('.shell-controls')?.insertAdjacentHTML('afterbegin', btn('', 'host-fullscreen', 'class="host-fullscreen"'));
      setHostFullscreen(hostFullscreen);
      if (focusedFullscreen) shell.querySelector('[data-action="host-fullscreen"]')?.focus({ preventScroll: true });
    }
    if (resultHome&&!projectWorkbench) {
      shell.querySelector('.chrome-title').textContent='成果与进度';
      const source=shell.querySelector('.main > .workspace-read-summary');
      if (source) shell.querySelector('.page-enter').append(source);
    }
    const identity = shell.querySelector('.host-project-identity');
    if (identity && projectOpen) identity.open = true;
    if (identity && projectFocused) identity.querySelector('summary').focus({ preventScroll: true });
    if (focusedStudioRegion && !routeChanged) {
      focusControl(`${focusedStudioRegion} [data-action="${CSS.escape(focused.dataset.action)}"]`);
    }
    if (navigationGroup && !routeChanged) focusControl(`[data-studio-group="${CSS.escape(navigationGroup)}"] > summary`);
    if (options.contained) {
      const back = shell.querySelector('[data-action="close"]');
      if (back && options.onClose) {
        back.textContent = '返回依据';
        back.setAttribute('aria-label', '返回依据');
      } else back?.remove();
    }
    const execution = shell.querySelector('[data-execution-location]');
    const position = executionPositions.get(execution?.dataset.executionLocation);
    renderedExecutionOwner = studio;
    if (position) {
      for (const disclosure of execution.querySelectorAll('details[data-execution-disclosure]')) {
        if (position.expanded.has(disclosure.dataset.executionDisclosure)) disclosure.open = position.expanded.get(disclosure.dataset.executionDisclosure);
      }
      if (!activeModal && position.focusedSummary && oldExecutionKey === execution.dataset.executionLocation) {
        execution.querySelector(`[data-execution-disclosure="${CSS.escape(position.focusedSummary)}"] > summary`)?.focus({ preventScroll: true });
      }
    }
    shell.querySelector('.main').scrollTo({ top: returnScroll ?? position?.scroll ?? (routeChanged ? 0 : mainScroll), behavior: 'instant' });
    if (activeModal) {
      shell.querySelector('.product').append(activeModal);
      suspendDialogBackground();
      if (modalScroller) modalScroller.scrollTop = modalScroll;
      if (modalFocus) modalFocus.focus({preventScroll:true});
      if (!activeModal.contains(root.activeElement)) focusControl('.dialog .modal-heading h2');
    }
    if(editing){const next=[...shell.querySelectorAll(`[${editing.field}]`)].find(el=>el.getAttribute(editing.field)===editing.key);if(next){next.focus({preventScroll:true});if(editing.start!==null&&typeof next.setSelectionRange==='function')next.setSelectionRange(editing.start,editing.end,editing.direction);}}
    if (studioField && !routeChanged) {
      const scope = shell.querySelector(`[data-studio-form="${CSS.escape(studioField.form)}"]`);
      const section = studioField.module !== undefined ? scope?.querySelector(`[data-studio-module="${CSS.escape(studioField.module)}"]`) : scope;
      const next = section?.querySelector(`[name="${CSS.escape(studioField.name)}"]`);
      next?.focus({preventScroll:true});
      if (studioField.start != null && typeof next?.setSelectionRange === 'function') next.setSelectionRange(studioField.start,studioField.end,studioField.direction);
    }
    if (!activeModal && !routeChanged && projectWorkbench) {
      const target = focusedAtlasAnchor ? shell.querySelector(`[data-atlas-focus="${CSS.escape(focusedAtlasAnchor)}"]`) :
        focusedPageTitle ? shell.querySelector('.studio-page-head h1') : focusedMain ? shell.querySelector('#kw-main') : null;
      target?.focus({preventScroll:true});
    }
    if(focusedTask){const taskHead=shell.querySelector('.task-head');if(taskHead?.dataset.taskHead===focusedTask)taskHead.querySelector('h1')?.focus({preventScroll:true});}
    if(records.state.focusDrawer){shell.querySelector('.record-drawer [data-record-close]')?.focus({preventScroll:true});records.state.focusDrawer=false;}
    else if(records.state.restoreRecord){const target=[...shell.querySelectorAll('[data-record]')].find(el=>el.dataset.record===records.state.restoreRecord);target?.focus({preventScroll:true});records.state.restoreRecord=null;}
    const recordDrawer=shell.querySelector('.record-drawer');
    if(recordDrawer){for(const el of shell.querySelectorAll('.chrome,.sidebar,.breadcrumbs,.hub-subnav,.record-columns,.record-executions'))el.inert=true;}
    if (focusedNode) [...shell.querySelectorAll('[data-node]')].find(node=>node.dataset.node===focusedNode)?.focus({preventScroll:true});
    if (moduleTrigger) ([...shell.querySelectorAll('[data-module-control]')].find(control=>control.dataset.action===moduleTrigger)
      ?? shell.querySelector('[data-module-select]'))?.focus({preventScroll:true});
    if (moduleSelectFocused) shell.querySelector('[data-module-select]')?.focus({preventScroll:true});
    const diagram = shell.querySelector('.module-scroll');
    if (diagram && state.zoom>1) diagram.scrollLeft = diagramOffset;
    if (focusedRouteControl) [...shell.querySelectorAll('[data-route-focus]')].find(control=>control.dataset.action===focusedRouteControl)?.focus({preventScroll:true});
    for (const details of shell.querySelectorAll('details[data-source-record]')) {
      if (openedErrors.has(details.dataset.sourceRecord)) details.open = true;
      if (focusedError === details.dataset.sourceRecord) details.querySelector('summary').focus({preventScroll:true});
    }
    if (provenanceFocus && displayedView === viewKey) {
      focusControl([`${provenanceFocus} > summary`, `${provenanceFocus} > .knowledge-use-heading h5`]);
    }
    if (displayedView !== undefined && displayedView !== viewKey) {
      showMotion(shell.querySelector('[role="tabpanel"]:not([hidden])') ?? shell.querySelector('.page-enter'), 'route');
    }
    if (displayedModule !== undefined && displayedModule !== state.selected && !route && state.view === 'modules') {
      showMotion(shell.querySelector('.module-inspector'), 'selection');
      showMotion(shell.querySelector('.module-visual'), 'related');
    }
    const inspectorKey = state.inspector ? JSON.stringify([state.inspector.type,state.inspector.taskId,state.inspector.id]) : null;
    if (inspectorKey && inspectorKey !== displayedInspector) {
      showMotion(shell.querySelector('.inspector-drawer:not([hidden])'), 'selection');
    }
    if (projectWorkbench) {
      const auxiliary = shell.querySelector('[data-atlas-aux-key]');
      if (auxiliary && auxiliary.dataset.atlasAuxKey === auxiliaryPanel?.dataset.atlasAuxKey) {
        for (const disclosure of auxiliaryDisclosures) {
          const replacement = auxiliary.querySelector(`[data-studio-disclosure="${CSS.escape(disclosure.dataset.studioDisclosure)}"]`);
          if (replacement) replacement.open = true;
        }
        const scroller = auxiliary.querySelector('.studio-aux-content');
        scroller.scrollTop = auxiliaryScroll;
        const enteredModal = !previousAuxiliary?.hasAttribute('aria-modal') && auxiliary.parentElement.hasAttribute('aria-modal');
        if (!activeModal && (auxiliaryFocus || enteredModal)) {
          const action = auxiliaryFocus?.dataset.action;
          const disclosure = auxiliaryFocus?.closest('details[data-studio-disclosure]')?.dataset.studioDisclosure;
          const target = action ? `.studio-aux [data-action="${CSS.escape(action)}"]` :
            disclosure ? `.studio-aux [data-studio-disclosure="${CSS.escape(disclosure)}"] > summary` : '.studio-aux h2';
          focusControl([target, '.studio-aux h2']);
        }
      }
      const candidate = shell.querySelector('[data-atlas-candidate]');
      if (auxiliary?.dataset.atlasAuxKey && auxiliary.dataset.atlasAuxKey !== displayedAtlasAuxiliary) showMotion(auxiliary, 'atlas-aux');
      if (candidate?.dataset.atlasCandidate && candidate.dataset.atlasCandidate !== displayedAtlasCandidate) showMotion(candidate, 'atlas-candidate');
      displayedAtlasAuxiliary = auxiliary?.dataset.atlasAuxKey;
      displayedAtlasCandidate = candidate?.dataset.atlasCandidate;
      if (freshProblem?.until > Date.now()) {
        const problem = [...shell.querySelectorAll('[data-result-key]')].find(element => element.dataset.resultKey === freshProblem.key);
        if (problem) { showMotion(problem, 'atlas-problem'); freshProblem = undefined; }
      } else freshProblem = undefined;
    }
    displayedView = viewKey;
    displayedRoute = routeKey;
    displayedModule = state.selected;
    if (noteFocused && previousObject && previousObject === visibleObjectKey && !activeModal) {
      restoreObjectPosition(openObjects.get(visibleObjectKey), true);
    }
    displayedInspector = inspectorKey;
    const reader = shell.querySelector('.studio-main .studio-document-reader');
    if (!activeModal && reader) studio?.restoreSelection(readerSelection(), reader);
    shell.querySelectorAll('[data-node]').forEach(n=>{
      n.addEventListener('pointerenter',()=>highlight(n.dataset.node));
      n.addEventListener('pointerleave',()=>highlight(state.selected));
    });
    shell.querySelectorAll('[data-module-peer]').forEach(control=>{
      control.addEventListener('pointerenter',()=>traceModuleRelation(control.dataset.modulePeer));
      control.addEventListener('pointerleave',()=>traceModuleRelation(null));
      control.addEventListener('focus',()=>traceModuleRelation(control.dataset.modulePeer));
      control.addEventListener('blur',()=>traceModuleRelation(null));
    });
    if (restoredPosition) {
      const main = shell.querySelector('.studio-main');
      main.scrollTop = restoredPosition.scroll;
      const trigger = restoredPosition.focus && `.studio-main [data-action="${CSS.escape(restoredPosition.focus)}"]`;
      const active = openObjects.get(visibleObjectKey);
      if (!(active?.noteOpen && active.editor && restoreObjectPosition(active, true))) {
        focusControl([trigger, '.studio-page-head h1', '#kw-main'].filter(Boolean), 'nearest');
      }
    } else if (newlyForbidden) {
      focusControl('.studio-page-head h1', 'nearest');
    }
    if (!activeModal) studio?.restorePersonalFocus?.(shell);
    if (options.workLocation && studio && !ide) {
      const main = shell.querySelector('.studio-main');
      main?.addEventListener('scrollend', rememberStudioPosition);
      rememberStudioPosition();
    }
    if (ide && projectWorkbench) ide.afterRender();
    syncMascot();
    if (ide && options.workLocation) rememberStudioPosition();
    particles?.attach(shell.querySelector('.main'));
    refresher.sync();
  }
  function highlight(id) {
    const edges=[...shell.querySelectorAll('.edge')];const related=new Set([id]);edges.forEach(e=>{if(e.dataset.from===id||e.dataset.to===id){related.add(e.dataset.from);related.add(e.dataset.to)}});
    shell.querySelectorAll('[data-node]').forEach(n=>n.classList.toggle('dim',Boolean(id)&&!related.has(n.dataset.node)));
    edges.forEach(e=>{const active=!id||e.dataset.from===id||e.dataset.to===id;e.style.opacity=active?'1':'.12';e.style.stroke=active?'var(--kw-accent)':'var(--kw-edge)';e.style.strokeWidth=active?'1.75':'1.05';e.setAttribute('marker-end',active?'url(#arrow-related)':'url(#arrow-muted)')});
  }
  function toast(message) {
    clearTimeout(toastTimer);shell.querySelector('.toast')?.remove();const el=document.createElement('div');el.className='toast';el.setAttribute('role','status');el.textContent=message;shell.querySelector('.product').append(el);toastTimer=setTimeout(()=>el.remove(),4500);
  }
  function focusControl(selectors, scroll) {
    for (const selector of Array.isArray(selectors) ? selectors : [selectors]) {
      for (const item of shell.querySelectorAll(selector)) {
        if (item.matches(':disabled') || item.closest('[inert],[hidden]')) continue;
        const disclosure = item.closest('details[data-studio-focus-disclosure]:not([open])');
        if (disclosure && disclosure.firstElementChild !== item && disclosure.getClientRects().length) disclosure.open = true;
        if (!item.getClientRects().length) continue;
        if (scroll) {
          if (item.tabIndex < 0 && !item.hasAttribute('tabindex')) item.tabIndex = -1;
          if (scroll === 'top') item.closest('.studio-main')?.scrollTo({ top: 0, behavior: 'instant' });
          else item.scrollIntoView({block:scroll === 'nearest' ? 'nearest' : 'start',behavior:'instant'});
        }
        item.focus({preventScroll:true});
        if (root.activeElement === item) return true;
      }
    }
    return false;
  }
  function trapTab(event, panel) {
    const items = [...panel.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex]')].filter(item =>
      item.tabIndex >= 0 && !item.matches(':disabled') && !item.closest('[inert]') && item.getClientRects().length);
    const first = items[0], last = items.at(-1), active = root.activeElement;
    if (!items.length || !panel.contains(active) || active === (event.shiftKey ? first : last) ||
        (event.shiftKey && active === panel.querySelector('h2[tabindex="-1"]'))) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }
  let dialogReturn, dialogBackground = [];
  function suspendDialogBackground() {
    dialogBackground = [...shell.querySelectorAll('.kw-skip,.desk-product > main,.product > :is(.chrome,.body,.kw-workspace-switcher,.footer,.mobile-tabs)')]
      .map(element => [element, element.inert]);
    for (const [element] of dialogBackground) element.inert = true;
  }
  function closeDialog(expected, restoreOrigin) {
    const modal = shell.querySelector('.dialog-backdrop');
    if (!modal || (expected && expected !== state.dialogElement)) return;
    const hadFocus = modal.contains(root.activeElement);
    const wasDesktopFinder = Boolean(modal.querySelector('[data-ide-finder]'));
    const reviewSession = modal.querySelector('[data-review-source-session]')?.dataset.reviewSourceSession;
    modal.remove();
    state.dialogElement = null;
    syncMascot();
    for (const [element, wasInert] of dialogBackground) element.inert = wasInert;
    dialogBackground = [];
    const previous = dialogReturn;
    dialogReturn = null;
    if (restoreOrigin) {
      if (hadFocus) restoreOrigin();
      return;
    }
    if (reviewSession) {
      const dock = shell.querySelector(`[data-native-dock][data-project-talk][data-session="${CSS.escape(reviewSession)}"]`);
      const seat = dock?.querySelector('slot[data-native-embed]');
      const panel = seat?.assignedElements().find(element => element.hasAttribute('data-xiaobai-native-portal'));
      const editor = panel?.querySelector(`[data-conversation-content][data-conversation-session="${CSS.escape(reviewSession)}"] [role="textbox"][contenteditable="true"]`);
      const returnTo = dock?.querySelector('[data-activation-notice="conversation"] button') || editor;
      if (returnTo?.getClientRects().length) {
        returnTo.focus();
        returnTo.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
    }
    if (previous?.isConnected) previous.focus({preventScroll:true});
    if (!previous || root.activeElement !== previous) {
      const surface = previous?.closest('.studio-aux') ? '.studio-aux' :
        previous?.closest('.studio-main') ? '.studio-main' :
        shell.querySelector('.studio-aux-region[aria-modal=true],.studio-nav-region[aria-modal=true]') ? '[aria-modal=true]' : '';
      const action = previous?.dataset.action;
      const match = action ? `${surface} [data-action="${CSS.escape(action)}"]`.trim() : '';
      const editorKey = wasDesktopFinder && previous?.dataset.ideFocusKey;
      const editor = editorKey ? `[data-ide-focus-key="${CSS.escape(editorKey)}"]` : '';
      const finder = wasDesktopFinder ? '.desk-controls [data-action="module-ide:ide:find"]' : '';
      const fallbacks = [editor, match, finder, surface === '.studio-aux' ? '.studio-aux h2' : '.studio-aux-region[aria-modal=true] h2',
        '.studio-close-nav', '.studio-page-head h1', '#kw-main'];
      focusControl(fallbacks.filter(Boolean), 'nearest');
    }
  }
  function dialog(titleText, body, apply) {
    const previous = state.dialogElement ? dialogReturn : root.activeElement;
    closeDialog();
    dialogReturn = previous;
    const backdrop = document.createElement('div');
    backdrop.className = 'dialog-backdrop';
    const el = document.createElement('section');
    el.className = 'dialog';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'kw-dialog-title');
    el.innerHTML = `<div class="modal-heading row spread"><h2 id="kw-dialog-title" tabindex="-1">${esc(titleText)}</h2><button type="button" aria-label="关闭弹窗" data-dialog-close>×</button></div><div class="dialog-body">${body}</div>`;
    state.dialogElement = el;
    backdrop.append(el);
    shell.querySelector('.product').append(backdrop);
    syncMascot();
    const input = '.dialog :is(input,textarea,select):not(:disabled,[readonly],[type=hidden],[type=checkbox],[type=radio])';
    const hasInput = el.querySelector('input:not([readonly],[type=hidden]),textarea:not([readonly]),select');
    const dismissFromBackdrop = !projectWorkbench || (!apply && !hasInput);
    suspendDialogBackground();
    el.querySelector('[data-dialog-close]').onclick = () => closeDialog(el);
    backdrop.addEventListener('pointerdown', event => { if (event.target === backdrop && !dismissFromBackdrop) event.preventDefault(); });
    backdrop.addEventListener('click', event => { if (event.target === backdrop && dismissFromBackdrop) closeDialog(el); });
    const confirm = el.querySelector('[data-dialog-apply]');
    confirm?.addEventListener('click', async () => {
      if (!apply || confirm.getAttribute('aria-busy') === 'true') return;
      confirm.setAttribute('aria-busy', 'true');
      try {
        await apply(el);
      } catch {
        const error = el.querySelector('[data-error], [data-ide-error]');
        if (error) error.textContent = '操作暂未完成，请核对当前记录后继续。';
        else toast('操作暂未完成，请核对当前记录后继续。');
      } finally {
        confirm.removeAttribute('aria-busy');
      }
    });
    focusControl([input,'.dialog .modal-heading h2']);
    return el;
  }
  function findProjectObjects(restore) {
    const read = workspace.snapshot();
    const scope = studioScope(read);
    if (!scope || !options.readProjectDirectory) {
      dialog('查找项目对象', '<p>当前连接暂不能读取项目目录。</p>' + btn('查看连接','navigate:capabilities'));
      return;
    }
    const watermark = restore?.watermark ?? String(read.data.projectContinuity.asOf);
    const panel = dialog('查找项目对象', `<form class="kw-find-form"><input name="search" aria-label="工作或模块的名称或 ID" maxlength="160" autocomplete="off" placeholder="工作或模块的名称、ID"><button type="submit">查找</button></form><div class="kw-find-results" aria-live="polite"></div>`);
    const results = panel.querySelector('.kw-find-results');
    const form = panel.querySelector('form');
    if (restore) form.elements.search.value = restore.query;
    let generation = 0;
    const sections = new Map();
    const current = ticket => ticket === generation && panel === state.dialogElement && equalStudioScope(scope, studioScope(workspace.snapshot()));
    async function load(kind, query, cursor, ticket) {
      const section = sections.get(kind);
      const next = section.querySelector('[data-next]');
      if (next) next.disabled = true;
      const status = section.querySelector('[role=status]');
      status.textContent = '正在查找…';
      try {
        const input = {kind, search:query, limit:12, as_of_seq:watermark, ...(cursor ? {cursor} : {})};
        const page = await options.readProjectDirectory(input);
        if (!current(ticket)) return;
        if (page?.schema !== 'project-directory/1' || page.kind !== kind || !equalStudioScope(scope,page) || String(page.asOf) !== watermark || !Array.isArray(page.items)) throw Error();
        next?.remove();
        const list = section.querySelector('[data-list]');
        for (const item of page.items) {
          const ref = item.ref ?? item.presentationRef;
          if (!ref || ref.project_id !== scope.projectId || ref.object_id !== item.id || !ref.digest) continue;
          const control = document.createElement('button');
          control.type = 'button';
          control.className = 'kw-find-result';
          control.innerHTML = `<b>${esc(item.title || item.name || item.id)}</b><small>${esc(item.id)}</small>`;
          control.onclick = () => {
            if (!current(ticket)) return;
            closeDialog(panel);
            const depth = state.navStack.length;
            studio.openDirectoryItem(page, item.id);
            if (state.navStack.length > depth) {
              state.navStack.at(-1).finder = {query, watermark, cursor, kind, id:item.id};
              render();
            }
          };
          list.append(control);
          if (restore?.id === item.id && restore.kind === kind && root.activeElement === form.elements.search) {
            control.focus({preventScroll:true});
            control.scrollIntoView({block:'nearest'});
          }
        }
        status.textContent = list.children.length ? '' : '未找到匹配项';
        if (page.nextCursor) {
          const more = document.createElement('button');
          more.type = 'button';
          more.dataset.next = '';
          more.textContent = '读取更多';
          more.onclick = () => void load(kind,query,page.nextCursor,ticket);
          section.append(more);
        }
      } catch (error) {
        if (!current(ticket)) return;
        if ([401,403].includes(error?.status) || error?.code === 'PROJECT_NOT_BOUND') {
          generation++;
          results.textContent = '当前项目目录授权已失效，请重新核对连接。';
          void workspace.load();
        } else {
          if (next) next.disabled = false;
          status.textContent = '这一目录读取失败，可重新查找。';
        }
      }
    }
    function search() {
      const ticket = ++generation;
      const query = form.elements.search.value.trim();
      results.replaceChildren();
      sections.clear();
      for (const [kind,label] of [['works','工作'],['modules','模块']]) {
        const section = document.createElement('section');
        section.innerHTML = `<h3>${label}</h3><div data-list></div><p role="status"></p>`;
        results.append(section);
        sections.set(kind, section);
        void load(kind, query, restore?.kind === kind && restore.query === query ? restore.cursor : null, ticket);
      }
    }
    form.addEventListener('submit', event => { event.preventDefault(); restore = null; search(); });
    search();
  }

  function referencePicker(trace=false) {
    dialog(trace?'指定追溯版本':'选择任务版本',`<p class="muted">${trace?'填写精确对象引用。':'填写要读取的任务引用。'}</p><textarea style="width:100%;height:150px;margin:18px 0" aria-label="对象引用">${esc(JSON.stringify(state.taskRef??{project_id:'',object_type:'task',object_id:'',revision_id:''},null,2))}</textarea><div class="row"><button class="primary" data-dialog-apply>读取版本</button></div><p data-error role="alert"></p>`,el=>{try{const ref=JSON.parse(el.querySelector('textarea').value);if(!['project_id','object_type','object_id','revision_id'].every(k=>typeof ref[k]==='string'&&ref[k]))throw new Error('请填写完整引用');if(!trace&&ref.object_type!=='task')throw new Error('请选择 task 类型');if(!state.projectId||ref.project_id!==state.projectId)throw new Error('引用必须属于当前查看项目');if(trace)state.traceRef=ref;else state.taskRef=ref;closeDialog();state.data=null;state.request++;refresh();}catch(e){el.querySelector('[data-error]').textContent=e.message}});
  }
  async function loadPulseFacts(){
    if(state.preview||state.disposed||!state.open||!readVisible()||typeof options.query!=='function'||!state.projectKey)return;
    return pulseFactsReader.load({projectKey:state.projectKey,asOf:state.asOf});
  }
  async function refresh(extra={}) {
    if(state.preview||state.disposed)return;
    if(state.view==='pulse'){await workspace.load();await loadPulseFacts();return}
    if (typeof options.query!=='function') { await workspace.load(); return; }
    let query=state.route?.taskId?'attempts.compare':QUERY_BY_VIEW[state.view],payload={};
    if(!state.projectKey){render();return}
    if(state.view==='trace'&&state.traceRef){query='project.trace';payload={root_ref:state.traceRef,direction:state.traceDirection,max_depth:state.traceDepth}}
    if(!query){render();return}
    if(['attempts.compare','environment.report'].includes(query)){if(!state.taskRef){render();return;}payload={task_ref:state.taskRef}}
    if(query==='events.read')payload={after:{commit_seq:'0',event_index:0},limit:EVENTS_PAGE_SIZE};
    const request=++state.request;const projectId=state.projectId;state.loading=true;state.error=null;render();
    try{const result=await options.query({query,payload,...state.projectKey?{project_key:state.projectKey}:{},...state.asOf?{as_of_seq:state.asOf}:{},...extra});if(request!==state.request||state.disposed)return;
      if(!result||typeof result!=='object'||!Object.hasOwn(result,'data'))throw new Error('查询返回缺少数据与水位');
      state.data=result.data;const {data,...meta}=result;state.meta=meta;state.projectId=result.project_id??state.projectId;state.head=String(result.freshness?.store_head_seq??result.as_of_seq??'0');
      if (options.whale && !state.asOf && result.project_id === projectId && /^(0|[1-9][0-9]*)$/.test(String(result.as_of_seq ?? ''))) {
        whaleRead = { generation: state.generation, seq: result.as_of_seq };
      }
    }catch(e){if(request!==state.request)return;state.error=String(e.message??e);state.data=null;state.meta=null}
    if(request===state.request){state.loading=false;render()}
  }
  async function navigate(view,{record=true,studio: studioNavigation=false,previousLocation,previousIde,managedImpact=null,origin,preserveLearning=false,fromFinder=false,fromAttention=false}={}) {
    palette?.close();
    const projectPage=projectWorkbench&&projectPages.has(view);
    if(!LABELS[view]&&!(hasResultHome&&view==='host-results')&&!projectPage)return;
    const menuWasOpen=state.studioMenuOpen;
    state.studioMenuOpen=false;
    const ideOrigin = previousIde ?? (shell.querySelector('.ide-app') ? ide?.location() : null);
    const objectChanged = previousIde && JSON.stringify(previousIde) !== JSON.stringify(ide?.location());
    if(record&&(view!==state.view||objectChanged||studioNavigation&&previousLocation?.id!==studio?.location()?.id)){
      state.navStack.push({view:state.view,activeTaskId:state.activeTaskId,route:state.route?structuredClone(state.route):null,
        studioRoute: studioNavigation ? previousLocation : studio?.location(), ideRoute: ideOrigin,
        returnAction: origin ?? (root.activeElement?.closest('.studio-main') ? root.activeElement.dataset.action : undefined),
        managedImpact: state.managedImpact, fromFinder, fromAttention,
        scroll: shell.querySelector('.main')?.scrollTop ?? 0});
    }
    if (!studioNavigation) {
      studio?.dismissSuccessFeedback();
      studio?.resetView();
    }
    workspace.clearRoute();
    Object.assign(state,{route:null,inspector:null,view,zoom:1,data:null,meta:null,error:null,loading:false,managedImpact});
    state.request++;
    render();
    if (projectWorkbench && (menuWasOpen || (record && !studioNavigation)) && !ide?.didRestoreEditorFocus?.()) {
      if (visibleObjectKey || !restoreObjectPosition(surfacePositions.get(view))) {
        focusControl(['.wsh-title', '.studio-page-head h1', '#kw-main'], 'nearest');
      }
    }
    if((view==='project-library'&&!preserveLearning)||view==='capabilities'||(view==='conversations'&&learning.status==='idle'))void readProjectLearning();
    if(projectPage && !state.asOf && workspace.snapshot().data)return;
    if(view==='records')await records.load();
    else if(view==='pulse'){await workspace.load();await loadPulseFacts()}
    else if(view==='board')await Promise.all([refresh(),loadActivityInbox()]);
    else if(['host-results','current-basis','execution-evidence'].includes(view))await workspace.load();
    else await refresh();
  }

  const whaleSessionId = () => options.currentConversationId ?? options.readWhaleSessionId?.();

  function syncMascot() {
    if (!whale && !options.mascotSessionActive?.()) return;
    const attention = ide?.readAttention();
    const product = shell.querySelector('.product');
    const palette = {};
    if (appearancePack && product) {
      for (const key of ['bg', 'sheet', 'item', 'ink', 'muted', 'accent', 'line']) {
        const name = '--desk-' + key;
        const color = product.style.getPropertyValue(name);
        if (color) palette[name] = color;
      }
    }
    const notifications = (attention?.items ?? []).map(({ key, kind, title, detail, action, actionLabel }) =>
      ({ key, kind, title, detail, action, actionLabel }));
    const scope = ide?.data.scope();
    mascotContext = { theme: state.theme, motionOff: Boolean(ide?.state.motionOff), palette, notifications,
      projectId: scope?.projectId, storeId: scope?.storeId,
      cue: notifications.find(item => item.key === attention?.cue?.key) ?? null,
      ready: Boolean(attention?.available && readVisible()), overlayOpen: Boolean(state.open && readVisible() && shell.querySelector('.desk-settings,.dialog')) };
    whale?.update();
    if (options.mascotSessionActive?.()) {
      window.dispatchEvent(new CustomEvent('xiaobai:workbench-mascot-sync', {
        detail: { sessionId: options.currentConversationId, ...mascotContext },
      }));
    }
  }

  function whaleStatus() {
    const scope = state.generation;
    const canConnect = state.preview || Boolean(state.projectKey && typeof options.query === 'function' &&
      workspace.snapshot().workspaceRead.status !== 'forbidden');
    const base = { ...mascotContext, theme: state.theme, panelOpen: state.open, scope, canConnect, preview: state.preview };
    if (state.preview) {
      const scene = whaleViewing ? options.whalePreviewState : null;
      return { ...base, connected: whaleViewing, state: scene,
        drift: scene === 'confused', pendingReview: scene === 'candidate', fault: scene === 'panicked',
        project: whaleViewing ? projectName() : null, seq: whaleViewing ? workspace.snapshot().data?.asOf : null,
        connection: '本地示例', message: '此控制使用预览数据。' };
    }
    if (!whaleViewing) return { ...base, connected: false, connection: '只读工作台',
      project: state.projectKey ? projectName() : null,
      message: canConnect ? '可为当前对话打开项目的只读连接。' : '打开工作台可选择项目并查看连接。' };
    const { data, workspaceRead } = workspace.snapshot();
    const authorized = workspaceRead.status !== 'forbidden';
    const queryRead = authorized && whaleRead?.generation === scope ? whaleRead : null;
    const sessionId = whaleSessionId();
    const facts = authorized ? whaleWorkspaceStatus(data, sessionId) : {};
    const pendingSyncTimedOut = facts.pendingSyncTimedOut || pendingWhaleSync(lifecycle.currentGaps(state.projectId), sessionId ?? null);
    const fault = Boolean(state.error || ['failed', 'forbidden'].includes(workspaceRead.status) || (facts.seq == null && queryRead?.fault));
    const connected = facts.seq != null || queryRead?.seq != null;
    const seq = state.asOf ?? facts.seq ?? queryRead?.seq;
    return { ...base, ...facts, connected, fault, pendingSyncTimedOut, seq,
      project: state.projectKey && authorized ? projectName() : null, connection: '只读工作台',
      message: !authorized ? '当前授权无法读取项目，请查看诊断。' : pendingSyncTimedOut ? '生命周期记录等待同步已超时。' :
        fault ? '项目读取失败，请查看诊断。' : !connected && state.open ? '请在工作台选择项目并检查读取状态。' : null };
  }

  function openWorkbench() {
    const first = !whaleViewing;
    state.open = true;
    whaleViewing = true;
    render();
    refreshAll();
    if (options.whale && first && !state.preview && state.projectKey && !state.meta &&
        !QUERY_BY_VIEW[state.view] && (whaleRead?.generation !== state.generation || whaleRead.seq == null)) {
      void readWhaleConnection();
    }
  }

  async function queryWhaleConnection(projectId, projectKey) {
    const result = await options.query({ query: 'project.overview', payload: {}, project_key: projectKey });
    if (result?.project_id !== projectId || !/^(0|[1-9][0-9]*)$/.test(String(result?.as_of_seq ?? ''))) {
      throw new Error('没有收到与当前项目匹配的读取水位。');
    }
    return result.as_of_seq;
  }

  async function readWhaleConnection() {
    const { generation, projectId, projectKey, request } = state;
    const current = () => !state.disposed && whaleViewing && generation === state.generation && request === state.request;
    try {
      const seq = await queryWhaleConnection(projectId, projectKey);
      if (!current()) return;
      whaleRead = { generation, seq };
      whale?.update();
    } catch {
      if (!current()) return;
      if (workspace.snapshot().workspaceRead.status !== 'available') {
        whaleRead = { generation, fault: true };
        whale?.update();
      }
    }
  }

  async function connectWhale() {
    const { generation, projectId, projectKey } = state;
    if (!projectKey) throw new Error('请在工作台选择当前项目。');
    let seq;
    try {
      seq = await queryWhaleConnection(projectId, projectKey);
    } catch {
      throw new Error('项目只读连接未能验证，请在工作台核对项目和读取权限。');
    }
    if (state.disposed || generation !== state.generation || projectKey !== state.projectKey) return;
    whaleRead = { generation, seq };
    openWorkbench();
  }

  function closeWorkbench() {
    state.open = false;
    state.loading = false;
    state.request++;
    workspace.invalidate();
    lifecycle.invalidate();
    pulseFactsReader.invalidate();
    refresher.sync();
    render();
    options.onClose?.();
  }

  async function openWhaleTarget(action) {
    if (!Object.hasOwn(whaleTargets, action) || state.disposed) return;
    if (!state.open) openWorkbench();
    const { generation } = state;
    if (ide && ['candidate', 'version'].includes(action)) {
      await workspace.load();
      if (state.disposed || !state.open || generation !== state.generation) return;
      const { workId } = whaleWorkspaceStatus(workspace.snapshot().data, whaleSessionId());
      if (workId) return ide.act(`ide:${action === 'version' ? 'open-work-diff' : 'open-execution'}:${encodeURIComponent(workId)}`);
    }
    const view = action === 'diagnostics' && !projectWorkbench && !whaleStatus().pendingSyncTimedOut
      ? 'capabilities' : whaleTargets[action];
    await navigate(view);
    if (view === 'lifecycle') await lifecycle.load();
  }

  async function whaleAction(action) {
    if (action === 'dismiss-cue') return ide?.act('ide:attention-dismiss');
    if (action.startsWith('notification:')) {
      if (!state.open) openWorkbench();
      return ide?.act('ide:attention-open:' + encodeURIComponent(action.slice('notification:'.length)));
    }
    if (action === 'connect' && !state.preview) return connectWhale();
    if (action === 'disconnect') {
      whaleViewing = false;
      whaleRead = null;
      state.generation++;
      state.data = state.meta = state.error = state.asOf = state.route = null;
      workspace.reset();
      lifecycle.reset();
      closeWorkbench();
      return;
    }
    if (action === 'toggle' && state.open) { closeWorkbench(); return; }
    if (action === 'open' || action === 'connect' || action === 'toggle') {
      openWorkbench();
      return;
    }
    return openWhaleTarget(action);
  }
  function simulate(action) {
    const base=SCENARIOS[state.scenario][1];const policy={...base,tools:{read_project:{kind:'read'},write_output:{kind:'scoped'},kernel_command:{kind:'kernel'}}};
    let result,message;
    if(action==='stop'){result=stoppingDecision(policy,{proposedReason:'completed'});message=result.action==='continue'?'继续一次：'+result.note:base.waiting==='human'?'结束本回合 · 等待人工审阅；项目尚未交付。':base.waiting==='unknown'?'结束本回合 · 保留效果未知，等待观察或对账。':'结束本回合。'}
    else{result=gateTool(policy,action==='read'?'read_project':action==='approve'?'kernel_command':'write_output',action==='approve'?{command:'approval.decide'}:{},true);message=result.allow?'已放行 · '+(action==='read'?'只读查询可继续。':'仅在已核实的执行范围内写入。'):'已阻断 · '+result.reason}
    state.simulation={step:action==='stop'?'04':'02',message};render();
  }
  shell.addEventListener('click',event=>{
    if (fromEmbeddedConversation(event)) return;
    if (event.composedPath().some(node => node.matches?.('a.kw-skip[href="#kw-main"]'))) {
      event.preventDefault();
      shell.querySelector('#kw-main')?.focus({preventScroll:true});
      return;
    }
    const errorSummary = event.target.closest?.('summary[data-error-preview]');
    if (errorSummary) {
      const record = errorSummary.parentElement;
      if (!record.open) showMotion(record, 'error');
      else delete record.dataset.motion;
      return;
    }
    const target=event.composedPath().find(x=>x?.dataset?.action);if(!target)return;const [action,...rest]=target.dataset.action.split(':');const value=rest.join(':');
    if (action === 'module-ide' && ide) {
      void ide.act(value, target);
      return;
    }
    const studioBack = action === 'nav-back' && target.dataset.studioBack;
    if ((action === 'project-studio' || studioBack) && studio) {
      const studioAction = studioBack || value;
      const returnToWork = studio.hasDocument() && studioAction.split(':')[0] === 'doc-back';
      void studio.act(studioAction, target.dataset.action).then(() => {
        if (!returnToWork || studio.hasDocument()) return;
        const work = openObjects.get(visibleObjectKey);
        if (work?.noteOpen && work.editor) restoreObjectPosition(work, true);
      });
      return;
    }
    if (action === 'object-open') { void activateObject(decodeURIComponent(value)); return; }
    if (action === 'object-shift') {
      const [direction, encoded] = value.split(':');
      const key = decodeURIComponent(encoded), order = [...openObjects.keys()];
      reorderObject(key, order[order.indexOf(key) + (direction === 'before' ? -1 : 1)]);
      return;
    }
    if (action === 'object-order-undo' && previousOrder) {
      const order = previousOrder;
      previousOrder = null;
      applyObjectOrder(order);
      focusControl('.kw-order summary');
      return;
    }
    if (action === 'object-close') {
      const key = decodeURIComponent(value), entry = openObjects.get(key);
      if (!entry) return;
      if (entry.note) closedNotes.set(key, entry.note); else closedNotes.delete(key);
      openObjects.delete(key);
      if (key === visibleObjectKey) {
        visibleObjectKey = null;
        const next = [...openObjects.keys()].at(-1);
        if (next) void activateObject(next); else void navigate(entry.view, {record:false});
      } else render();
      return;
    }
    if (action === 'object-note') {
      const entry = openObjects.get(visibleObjectKey);
      if (!entry) return;
      entry.noteOpen = !entry.noteOpen;
      render();
      focusControl(entry.noteOpen ? '[data-object-note]' : '[data-action="object-note"]');
      return;
    }
    if (action === 'project-find') { findProjectObjects(); return; }
    if (action === 'host-project-connection' || action === 'workspace-commands') {
      state.studioMenuOpen = false; render(); focusControl('.studio-menu-button');
      if (action === 'workspace-commands') palette?.open(); else options.showHostProjectConnection?.(root.activeElement);
      return;
    }
    if (action==='studio-menu') {
      state.studioMenuOpen=!state.studioMenuOpen;
      render();
      focusControl(state.studioMenuOpen ? ['.studio-navigation [aria-current="page"]', '.studio-close-nav'] :
        ['.studio-menu-button', '.studio-aux-region[aria-modal=true] h2']);
      return;
    }
    if (action==='architecture-scope') {
      state.architectureScope=value;
      render();
      return;
    }
    if (action==='host-current-session') {
      try { options.showHostConversation?.(); } catch { toast('暂时无法返回当前对话'); }
      return;
    }
    if (action==='learning-refresh') { void readProjectLearning(); return; }
    if (action==='learning-older' && learning.page?.nextCursor) { void readProjectLearning(learning.page.nextCursor); return; }
    if (action==='learning-observation') {
      if (!learningContext() || learning.status!=='ready' || state.view!=='project-library') return;
      const session = learningObservationSession(learning.page, value);
      if (session) options.openHostSession?.(session);
      return;
    }
    if (action==='learning-inspect' || action==='issue-inspect') {
      const isLearning = action==='learning-inspect';
      const context = learningContext();
      if (!context || (isLearning ? learning.status!=='ready' : !hostResults() || hostResults().stale)) return;
      const view = isLearning ? 'project-library' : 'errors';
      const selector = isLearning ? '[data-learning-record="' + CSS.escape(value) + '"]' :
        '[data-source-record="' + CSS.escape('issue-' + value) + '"]';
      const localized = state.view===view ? Promise.resolve() : navigate(view, { origin: target.dataset.action, preserveLearning: isLearning });
      const request = state.request;
      void localized.then(() => {
        if (state.view!==view || state.request!==request || !learningContextIsCurrent(context) || state.asOf) return;
        const source = shell.querySelector(selector);
        if (!source) { toast('本次读取未找到原记录。'); return; }
        let ancestor = source.parentElement?.closest('details');
        while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement?.closest('details'); }
        const detail = source.matches('details') ? source : source.querySelector('details');
        if (detail) detail.open = true;
        focusControl([`${selector} > summary`, `${selector} > .knowledge-use-heading h5`], 'nearest');
      });
      return;
    }
    if (action==='learning-policy') { void updateLearningPolicy(value === 'enable'); return; }
    if (action==='learning-delivery') {
      if (!learningContext() || learning.status!=='ready' || state.view!=='project-library') return;
      const receipt=learning.page?.deliveries?.[Number(value)];
      if (receipt?.session_id) options.openHostSession?.(receipt.session_id);
      return;
    }
    if (action==='host-result-attach') { attachProjectResult(Number(value)); return; }
    if (action==='locate-managed-impact') {
      void navigate('project-managed-impact', { managedImpact: value, origin: target.dataset.action }).then(() => {
        if (state.view !== 'project-managed-impact' || state.managedImpact !== value) return;
        focusControl([`[data-atlas-focus="${CSS.escape(value)}"]`, '.project-workbench-heading h1', '#kw-main'], 'nearest');
      });
      return;
    }
    if (action==='project-impact-decision') { decideProjectImpact(value); return; }
    if (action==='open-task-source-session') {
      const snapshot=workspace.snapshot();
      const tasks=snapshot.data?.tasks??[];
      const task=state.view==='execution-evidence' ?
        (!state.asOf && snapshot.workspaceRead?.status==='available' && !snapshot.workspaceRead.stale ?
          tasks.find(row=>row.id===state.cognitiveTaskId)??tasks[0] : null) :
        tasks.find(row=>row.id===state.workspace?.route?.id);
      const session=task?.sourceResults?.[Number(value)]?.sessionId;
      if (session) options.openHostSession?.(session);
      return;
    }
    if (action==='collaboration' && ['enable','read','reopen'].includes(value)) { void changeHostCollaboration(value); return; }
    if (action==='project-learning') {
      if (!learningContext() || learning.status!=='ready' || state.view!=='project-library') return;
      const [choice,index]=rest;
      const item=learning.page?.experiences[Number(index)];
      if (!item || !learning.page?.can_review || !['allow','disable','revoke','amend'].includes(choice)) return;
      if (choice==='amend') amendProjectLearning(item);
      else if (choice==='allow') reviewLearningUse(item);
      else void updateProjectLearning({action:choice,ref:item.ref});
      return;
    }
    if (action==='learning-source') {
      if (!learningContext() || learning.status!=='ready' || state.view!=='project-library') return;
      const [index,use]=rest.map(Number);
      const session=learning.page?.experiences[index]?.uses?.[use]?.result?.session_id;
      if (session) options.openHostSession?.(session);
      return;
    }
    if (action === 'host-fullscreen') {
      try { options.toggleHostFullscreen(); } catch { toast('暂时无法切换工作台布局'); }
      return;
    }
    if (action === 'host-results-older') { void loadOlderHostResults(); return; }
    if (action === 'host-results-current') { olderHostResults = null; hostResultsRequest = null; render(); return; }
    if (action === 'host-issue-session' && state.view==='errors' && learningContext()) {
      const session=issueSession(hostResults(), value);
      if (session) options.openHostSession?.(session);
      return;
    }
    if (action === 'host-project-files') {
      try { options.openHostFiles?.(); } catch { toast('暂时无法打开项目文件'); }
      return;
    }
    if (['host-result-file', 'host-result-download', 'host-result-session', 'host-result-gap'].includes(action)) {
      const page = hostResults();
      const index = Number(rest[0]);
      try {
        if (action === 'host-result-file' || action === 'host-result-download') {
          const file = page?.items[index]?.artifacts[Number(rest[1])];
          if (file?.current === 'available') {
            if (action === 'host-result-file') options.openHostFile?.(file.path);
            else if (/\.html?$/i.test(file.path)) void downloadHostResult(file, target);
          }
        } else {
          const sessionId = (action === 'host-result-gap' ? page?.gaps?.[index] : page?.items[index])?.sessionId;
          if (sessionId) options.openHostSession?.(sessionId);
        }
      } catch { toast('暂时无法打开原会话或当前文件'); }
      return;
    }
    if(action==='pm'){projectManager.action(value);return}
    if(action==='ws'){
      if(value.startsWith('inspect:')){const [,type,...ids]=value.split(':');inspect({type,id:ids.join(':'),taskId:state.activeTaskId});return;}
      if(value.startsWith('module:')){inspect({type:'module',id:value.slice('module:'.length),taskId:state.activeTaskId});return;}
      workspace.action(value);
      return
    }
    if(action==='records'){records.action(value);return}
    if(action==='lc'){lifecycle.action(value);return}
    if(action==='project-picker'){projectPicker();return}
    if(action==='project-management'){manageProjects();return}
    if(action==='inspector-close'){inspect(null);return}
    if(action==='project-select'){selectProject(value);return}
    if(action==='enter-module'){state.selected=value;enterRoute({moduleId:value,tab:'overview'});return}
    if(action==='enter-task'){enterRoute({moduleId:state.route?.moduleId??'K-DESIGN',taskId:value,tab:'overview'});return}
    if(action==='enter-attempt'){enterRoute({moduleId:state.route?.moduleId??'K-EXECUTION',taskId:state.route?.taskId??state.taskRef?.object_id,attemptId:value,tab:'overview'});return}
    if(action==='route-tab'){state.route.tab=value;render();return}
    if(action==='route-root'){navigate('modules');return}
    if(action==='route-back'){const route=state.route;if(route?.attemptId)enterRoute({moduleId:route.moduleId,taskId:route.taskId,tab:'attempts'});else if(route?.taskId)enterRoute({moduleId:route.moduleId,tab:'tasks'});else navigate('modules');return}
    if(action==='requirement-detail'){const req=SAMPLE.requirements.find(r=>r.id===value);if(req)dialog(req.title,facts([['要求',esc(req.id)],['固定版本',esc(req.revision)],['必需',req.required?'是':'可选'],['检查状态','按各候选分别记录']]));return}
    if(action==='navigate'){ide?.captureFocus?.();closeDialog();navigate(value);return}
    if(action==='nav-back'){
      const previous=state.navStack.pop();
      if (!previous) {
        if (ide && state.view !== 'overview') {
          void navigate('overview', { record: false }).then(() => focusControl('#kw-main'));
        }
        return;
      }
      if (previous.ideRoute && ide?.restoreLocation(previous.ideRoute)) {
        void navigate(previous.view, { record: false }).then(() => {
          if (ide?.didRestoreEditorFocus?.()) return;
          shell.querySelector('.studio-main')?.scrollTo({ top: previous.scroll ?? 0, behavior: 'instant' });
          const control = previous.returnAction ? `.studio-main [data-action="${CSS.escape(previous.returnAction)}"]` : null;
          focusControl([control, '.wsh-title', '.ide-page-head h1', '#kw-main'].filter(Boolean), 'nearest');
        });
        return;
      }
      const fromManagedImpact = state.view === 'project-managed-impact' && previous.view === 'overview';
      studio?.dismissSuccessFeedback();
      if(previous.route){state.route=previous.route;state.view=previous.view;render();}
      else if (studio) {
        if (previous.linkedTaskOrigin) {
          selectActiveTask(previous.activeTaskId);
          state.taskRef = previous.taskRef;
        }
        const restorePreviousPosition = () => {
          if (state.view !== previous.view) return;
          shell.querySelector('.studio-main')?.scrollTo({top:previous.scroll,behavior:'instant'});
          const control = previous.returnAction ? `[data-action="${CSS.escape(previous.returnAction)}"]` :
            previous.linkedTaskOrigin ? '[data-action^="project-studio:open-formal:"]' : null;
          focusControl([...(control ? [`.studio-main ${control}`] : []),
            ...(fromManagedImpact ? ['.studio-attention h2'] : []), '.studio-page-head h1', '#kw-main'], 'nearest');
        };
        studio.restoreLocation(previous.studioRoute ?? null, restorePreviousPosition);
        void navigate(previous.view, {record:false, studio:true, managedImpact:previous.managedImpact});
        restorePreviousPosition();
        if (previous.finder) findProjectObjects(previous.finder);
      } else navigate(previous.view,{record:false});
      return
    }
    if(action==='module'){
      state.selected=value;
      if(state.view==='modules'){
        state.inspector=null;
        render();
        if(compactModules && target.matches('.module-list-row')) {
          const heading=shell.querySelector('.module-inspector h2');
          heading?.focus({preventScroll:true});
          heading?.scrollIntoView({block:'start',behavior:'instant'});
        }
      }else inspect({type:'module',id:value,taskId:state.activeTaskId});
      return;
    }
    if(action==='module-list-return'){shell.querySelector('.module-list-row[aria-pressed="true"]')?.focus();return}
    if(action==='board-filter'){state.boardFilter=value;render();return}
    if(action==='inbox'&&value==='more'){loadActivityInbox();return}
    if(action==='modulemode'){state.moduleMode=value;render();return}
    if(action==='moduledisplay'){state.moduleDisplay=value;render();return}
    if(action==='modulescope'){state.moduleScope=value;render();return}
    if(action==='open'){openWorkbench();return}
    if(action==='close'){closeWorkbench();return}
    if(action==='theme'){cycleTheme();return}
    if(action==='density'){toggleDensity();return}
    if(action==='palette'){palette?.open();return}
    if(action==='refresh'){if(state.preview)workspace.load();else if(state.asOf)refresh();else refreshAll();toast(state.preview?'预览已重新加载（示例数据，不写入）':'正在读取当前数据');return}
    if(action==='graph-locate'){locateSelectedModule();return}
    if(action==='zoom'){state.zoom=value==='reset'?1:Math.min(1.6,Math.max(.65,state.zoom+(value==='in'?.15:-.15)));render();if(value!=='reset')locateSelectedModule();return}
    if(action==='attempt'){state.selectedAttempt=value;navigate('execution');return}
    if(action==='reqtab'){state.reqTab=value;render();return}
    if(action==='check'){const [id,i]=rest;state.checkDetail=`${id} / ${SAMPLE.attempts[Number(i)].attempt_id}：${({pass:'固定候选的检查已通过',fail:'清单检查失败，原证据已保留',unknown:'尚无可确认结果',na:'此项不适用'})[SAMPLE.requirements.find(r=>r.id===id).checks[Number(i)]]}。`;render();return}
    if(action==='stage'){state.stage=Number(value);const views=['requirements','dispatch','dispatch','execution','execution','compare','delivery','delivery'];navigate(views[state.stage]);return}
    if(action==='outputfilter'){state.outputFilter=value;render();return}
    if(action==='scenario'){state.scenario=value;state.simulation=null;render();return}
    if(action==='simulate'){simulate(value);return}
    if(action==='task-picker'){referencePicker();return}
    if(action==='trace-ref'){referencePicker(true);return}
    if(action==='trace-node'){state.traceNode=value;state.traceDetail=state.preview?`${value} / 精确版本已固定；来源关系保留。`:value;render();return}
    if(action==='events-next'){
      const asOf = state.meta?.as_of_seq;
      const after = eventsPageCursor(state.data, asOf);
      if (state.view === 'events' && !state.loading && after) {
        refresh({ payload:{ after, limit:EVENTS_PAGE_SIZE }, as_of_seq:asOf });
      }
      return;
    }
    if(action==='next-page' && state.meta?.next_page_token){refresh({page_token:state.meta.next_page_token});return}
    if(action==='search'){palette?.open();return}
    if(action==='history'){if(value==='current'){state.asOf=null;state.data=null;refreshAll();return}if(value==='cancel'){closeDialog();return}const watermarkCap=capability('lifecycle.history_watermark');
      if(state.preview){dialog('固定历史水位',`<label>提交序号 <input aria-label="提交序号" inputmode="numeric" value="48" disabled></label><div class="gate-reason" style="display:block;margin-top:12px"><strong>预览 · 不写入</strong> · ${esc(watermarkCap.reason)}。${esc(watermarkCap.remediation)}。</div><div class="modal-actions">${btn('回到当前水位','history:current','class="btn"')}${btn('取消','history:cancel','class="btn"')}</div>`);return}
      dialog('固定历史水位',`<label>提交序号 <input aria-label="提交序号" inputmode="numeric" value="${esc(state.asOf??state.head)}"></label><p class="muted">有效范围 #1—#${esc(state.head)} · 当前水位 #${esc(state.head)}</p><button class="primary" data-dialog-apply>读取此水位</button><div class="modal-actions">${btn('取消','history:cancel','class="btn"')}</div><p data-error role="alert"></p>`,el=>{const seq=el.querySelector('input').value;if(!/^(0|[1-9][0-9]*)$/.test(seq)||BigInt(seq)>BigInt(state.head)){el.querySelector('[data-error]').textContent='请输入有效且不超过当前账本的序号。';return}state.asOf=seq;state.data=null;workspace.invalidate();lifecycle.invalidate();refresher.sync();closeDialog();refresh()});return}
    if(action==='human-review'){const reviewCap=capability('delivery.human_review');dialog('人工审阅入口',`${reviewCap.state==='unavailable'?`<div class="notice">未连接独立可信人审通道。</div>`:''}${facts([['快照摘要','<code>9ab4c0e7</code>'],['候选','attempt-b'],['交付目标','reports/']])}<p class="muted">${esc(reviewCap.remediation)}。当前预览不会产生批准记录。</p><div class="modal-actions">${btn('查看能力与环境','navigate:capabilities','class="btn"')}${btn('返回交付与审阅','navigate:delivery','class="btn"')}${btn('关闭','history:cancel','class="btn"')}</div>`);return}
    if(action==='cleanup'){dialog('清理预览',table(['输出','当前保护','可执行'],[['scratch.txt','任务尚未关闭','否'],['check.log','保留期未到','否'],['failed-check.log','失败证据','否'],['report.md','已采用引用','否']])+ '<p class="muted">预览不移动文件。实际执行需要重新检查引用并取得独立清理授权。</p>');return}
    if(action==='snapshot'){dialog('固定交付快照',facts([['摘要','9ab4c0e7'],['需求','r3'],['候选','manifest r2'],['目标','reports/'],['规则','r2'],['验收','verification r1']]));return}
    if(action==='file'){const file=SAMPLE.outputs.find(x=>x.path===value);dialog(esc(file.path),facts([['来源',file.attempt],['字节',String(file.bytes)],['摘要',file.digest+'…'],['状态',file.status],['归属',file.disposition]]));return}
    if(action==='observe'){toast('预览：保留原 operation_id 与幂等键，只读取原回执，不重启执行。');return}
    if(action==='selection'){toast('选择依据：attempt-b 的必需项全部通过；原失败与未知尝试保留。');return}
    if(action==='event'||action==='version'){dialog('记录引用',`<p>序号 / 版本 <code>${esc(value)}</code></p><p class="muted">${state.preview?'示例记录，精确内容需由项目查询提供。':'当前接口未提供此记录的完整正文读取。'}</p>`);return}
  });
  shell.addEventListener('keydown',event=>{
    if (event.defaultPrevented || event.isComposing || fromEmbeddedConversation(event)) return;
    const dialogPanel = shell.querySelector('.dialog');
    const modal = dialogPanel ?? shell.querySelector('.studio-aux-region[aria-modal=true],.studio-nav-region[aria-modal=true]');
    if (event.key === 'Tab' && modal) {
      trapTab(event, modal);
      event.stopImmediatePropagation();
      return;
    }
    if (event.key === 'Escape' && (event.repeat || dialogPanel || state.studioMenuOpen || studio?.hasAuxiliary() || studio?.hasDocument())) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (dialogPanel) closeDialog();
      else if (state.studioMenuOpen) {
        state.studioMenuOpen = false;
        render();
        focusControl(['.studio-menu-button', '.studio-aux-region[aria-modal=true] h2']);
      } else if (studio.hasDocument()) studio.backDocument();
      else studio.closeAux();
      return;
    }
    if (projectWorkbench && !modal) {
      const tab = event.target.closest('.studio-tabs [role=tab]');
      if (tab && ['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) {
        const tabs = [...tab.parentElement.querySelectorAll('[role=tab]')];
        const index = event.key==='Home'?0:event.key==='End'?tabs.length-1:
          (tabs.indexOf(tab)+(event.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;
        tabs[index].focus(); event.preventDefault(); return;
      }
    }
  });
  shell.addEventListener('keydown',event=>{if(event.defaultPrevented||event.isComposing||fromEmbeddedConversation(event))return;if(records.keydown?.(event))return;if(records.state.selected&&event.key==='Tab'){const drawer=shell.querySelector('.record-drawer');if(drawer){trapTab(event,drawer);return}}if(workspace.keydown(event))return;if(['Enter',' '].includes(event.key)&&event.target.matches('svg [role=button][data-action]')){event.preventDefault();event.target.dispatchEvent(new MouseEvent('click',{bubbles:true}));}if(event.key==='Escape'&&!state.preview&&(!options.contained||options.onClose)){event.preventDefault();event.stopPropagation();closeWorkbench()}});
  shell.addEventListener('dblclick',event=>{const node=event.composedPath().find(x=>x?.dataset?.node);if(node&&state.view==='modules')enterRoute({moduleId:node.dataset.node,tab:'overview'})});
  let pointerFrame;
  shell.addEventListener('pointermove',event=>{if(options.contained||event.pointerType==='touch'||matchMedia('(prefers-reduced-motion: reduce)').matches||pointerFrame)return;const surface=event.composedPath().find(x=>x?.matches?.('.hover-surface,.visual'))??shell.querySelector('.product');if(!surface)return;pointerFrame=requestAnimationFrame(()=>{pointerFrame=null;if(!surface.isConnected)return;const rect=surface.getBoundingClientRect(),x=event.clientX-rect.left,y=event.clientY-rect.top;surface.style.setProperty('--mouse-x',`${x}px`);surface.style.setProperty('--mouse-y',`${y}px`);surface.style.setProperty('--parallax-x',String(x/rect.width-.5));surface.style.setProperty('--parallax-y',String(y/rect.height-.5));surface.classList.add('pointer-lit')})});
  shell.addEventListener('pointerout',event=>{const surface=event.composedPath().find(x=>x?.classList?.contains('pointer-lit'));if(surface&&!surface.contains(event.relatedTarget))surface.classList.remove('pointer-lit')});
  shell.addEventListener('input',event=>{if(fromEmbeddedConversation(event)||ide?.input(event))return;studio?.input(event);if(workspace.input(event))return;const field=event.target.dataset.input;if(field==='contextBudget'){state.contextBudget=Number(event.target.value);const scroll=shell.querySelector('.main').scrollTop;render();shell.querySelector('.main').scrollTop=scroll;shell.querySelector('[data-input=contextBudget]').focus()}});
  shell.addEventListener('submit', event => {
    if (event.target.matches?.('[data-ide-product-form]')) { void ide?.submitProduct(event); return; }
    if (event.target.matches?.('[data-ide-form]')) { ide?.submit(event); return; }
    if (event.target.matches('[data-studio-form]')) void studio?.submit(event);
  });
  shell.addEventListener('toggle', event => {
    const group = event.target.dataset.studioGroup;
    if (group && event.isTrusted) openedNavigationGroups.set(group, event.target.open);
  }, true);
  shell.addEventListener('focusout', captureObjectPosition, true);
  shell.addEventListener('pointerdown', captureObjectPosition, true);

  shell.addEventListener('dragstart', event => {
    const tab = event.target.closest('.kw-object[data-object-tab]');
    if (!tab || !event.dataTransfer) return;
    draggedObject = decodeURIComponent(tab.dataset.objectTab);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', '项目标签');
  });
  shell.addEventListener('dragover', event => {
    if (draggedObject && event.target.closest('.kw-object')) event.preventDefault();
  });
  shell.addEventListener('drop', event => {
    const tab = event.target.closest('.kw-object[data-object-tab]');
    if (!tab || !draggedObject) return;
    event.preventDefault();
    reorderObject(draggedObject,decodeURIComponent(tab.dataset.objectTab));
    draggedObject = null;
  });
  shell.addEventListener('dragend', () => { draggedObject = null; });
  shell.addEventListener('keyup', event => {
    captureObjectPosition(event);
    if (event.target.matches('[data-object-note], [data-studio-form] :is(input, textarea)')) rememberStudioPosition();
  }, true);
  shell.addEventListener('select', event => {
    captureObjectPosition(event);
    rememberStudioPosition();
  }, true);
  shell.addEventListener('input', event => {
    const entry = openObjects.get(visibleObjectKey);
    if (!event.target.closest('[data-studio-form]') && !event.target.matches('[data-object-note]')) return;
    if (entry && event.target.matches('[data-object-note]')) entry.note = event.target.value;
    if (entry && studio?.location()?.id === entry.route.id) entry.route = structuredClone(studio.location());
    captureObjectPosition();
    rememberStudioPosition();
  });
  shell.addEventListener('change',event=>{if(event.target.hasAttribute('data-module-select')){state.selected=event.target.value;render();return;}if(workspace.change(event))return;if(lifecycle.change(event)){render();return}const cognitive=event.target.dataset.cognitive;if(cognitive){if(cognitive==='task'){state.cognitiveTaskId=event.target.value;state.cognitiveLeftPlanId=null;state.cognitiveRightPlanId=null}else if(cognitive==='left')state.cognitiveLeftPlanId=event.target.value;else if(cognitive==='right')state.cognitiveRightPlanId=event.target.value;render();return}if(event.target.matches('[data-restore-ack]')){const submit=shell.querySelector('[data-restore-submit]');if(submit)submit.disabled=!state.preview||!event.target.checked;return}const field=event.target.dataset.input;if(field==='traceDirection'||field==='traceDepth'){state[field]=field==='traceDepth'?Number(event.target.value):event.target.value;if(state.preview)render();else refresh()}});
  const VIEW_GROUP_ICONS={board:'board',project:'overview',insight:'compare',work:'conversations',facts:'ledger',experience:'book',governance:'shield'};
  function paletteSections(){
    const projectLabels = projectWorkbench ? Object.fromEntries([
      ...projectNavigation.map(([id,label]) => [id,label]), ...studioGroups.flatMap(entry => entry[2]),
      ['project-managed','受管任务'], ['project-relations','业务关系'], ['project-impact','版本影响'],
    ]) : {};
    const viewItems=Object.entries(projectWorkbench ? projectLabels : LABELS).map(([id,label])=>{
      const group=GROUPS.find(entry=>entry.items.some(item=>item[0]===id));
      return {id:'view:'+id,kind:'视图',label,hint:group?.label??'',icon:svgIcon(VIEW_GROUP_ICONS[group?.id]??'arrow'),run:()=>navigate(id)};
    });
    const actions=[
      {id:'theme',kind:'外观',label:`主题：${themeLabel()}`,hint:`切换为 ${THEME_LABEL[THEME_MODES[(THEME_MODES.indexOf(themeMode)+1)%THEME_MODES.length]]}`,icon:svgIcon('theme'),run:cycleTheme},
      {id:'density',kind:'外观',label:`密度：${density==='compact'?'紧凑':'舒适'}`,hint:'切换卡片与表格留白',icon:svgIcon('density'),run:toggleDensity},
      {id:'refresh',kind:'操作',label:'重新读取当前数据',hint:'按当前水位只读重读，不写入',icon:svgIcon('refresh'),run:()=>{if(state.preview){workspace.load();toast('预览已重新加载（示例数据，不写入）')}else if(state.asOf)refresh();else refreshAll();}},
      {id:'project',kind:'操作',label:'项目管理',hint:'查看项目空间',icon:svgIcon('projects'),run:()=>manageProjects()},
    ];
    const recent=state.navStack.slice(-4).reverse().filter(entry=>LABELS[entry.view]).map(entry=>({id:'recent:'+entry.view,kind:'最近',label:LABELS[entry.view],hint:'最近查看',icon:svgIcon('history'),run:()=>navigate(entry.view)}));
    return [{title:'跳转视图',items:viewItems},{title:'快捷操作',items:actions},{title:'最近查看',items:recent}];
  }
  const canOpenPalette = () => !shell.querySelector('.dialog,[aria-modal=true]');
  palette=createCommandPalette({root,getSections:paletteSections,onSelect:item=>item.run?.(),isPreview:state.preview,keyTarget:options.contained?root:document,
    canOpen:canOpenPalette,canOpenFromShortcut:()=>canOpenPalette()&&!shell.querySelector('.desk-product:not([hidden])')});
  const resetSession=()=>{closeDialog();state.route=null;state.projectKey=null;state.generation++;state.request++;state.taskRef=null;state.traceRef=null;state.data=null;state.meta=null;state.asOf=null;state.projectId=null;state.head='0';if(state.projects.length===1){state.projectKey=state.projects[0].key;state.projectId=state.projects[0].projectId}state.loading=false;state.error=null;workspace.reset();lifecycle.reset();records.reset();activityInbox.reset();pulseFactsReader.invalidate();void readHandshake();render();refreshAll()};
  if(options.session?.subscribe)unsub.push(options.session.subscribe(resetSession));
  if(options.session?.projection?.subscribe)unsub.push(options.session.projection.subscribe(()=>refresher.request(true)));
  if (options.mascotSessionActive) {
    const matches = event => event.detail?.sessionId === options.currentConversationId && options.mascotSessionActive();
    const request = event => { if (matches(event)) syncMascot(); };
    const action = event => {
      if (!matches(event) || !readVisible() || !mascotContext.ready || event.defaultPrevented) return;
      if (event.detail.projectId !== mascotContext.projectId || event.detail.storeId !== mascotContext.storeId) return;
      const value = event.detail.action;
      if (value !== 'dismiss-cue' && !(typeof value === 'string' && value.startsWith('notification:'))) return;
      event.preventDefault();
      if (value === 'dismiss-cue' && event.detail.cueKey !== mascotContext.cue?.key) return;
      void whaleAction(value);
    };
    window.addEventListener('xiaobai:workbench-mascot-request', request);
    window.addEventListener('xiaobai:workbench-mascot-action', action);
    unsub.push(() => {
      window.removeEventListener('xiaobai:workbench-mascot-request', request);
      window.removeEventListener('xiaobai:workbench-mascot-action', action);
      window.dispatchEvent(new CustomEvent('xiaobai:workbench-mascot-sync', { detail: {
        sessionId: options.currentConversationId, notifications: [], cue: null, ready: false, overlayOpen: false,
      } }));
    });
  }
  if (options.whale) whale = mountWhale(whaleDock ? document.body : root, {
    getStatus: whaleStatus,
    onAction: whaleAction,
    onInspect: () => refresher.request(),
    storageKey: state.preview ? 'xiaobai-preview-workbench-whale' : 'xiaobai-hannes-whale',
  });
  function loadCatalog() {
    if (catalogFlight) return catalogFlight;
    catalogStatus = 'catalog-loading';
    catalogReason = null;
    render();
    catalogFlight = Promise.resolve().then(async () => {
      const result = state.preview
        ? await fetch(new URL('./catalog.json', import.meta.url)).then(response => response.json())
        : await options.catalog();
      if (state.disposed) return;
      state.catalog = state.preview ? result : result.modules;
      state.capabilities = result.capabilities ?? result.modules?.capabilities ?? null;
      if (!state.preview) {
        state.projects = result.projects ?? (result.projectId ? [
          { key: 'default', name: result.projectId, projectId: result.projectId, group: '当前连接', access: 'read' },
        ] : []);
        if (state.projects.length === 1) {
          state.projectKey = state.projects[0].key;
          state.projectId = state.projects[0].projectId;
        }
      }
      catalogStatus = state.projectKey ? 'catalog-ready' : state.projects.length ? 'catalog-selection' : 'catalog-empty';
      state.workflowConfigured = result.workflow === true;
      state.recordsConfigured = result.records === true;
      state.inboxConfigured = result.inbox === true;
      state.gates = Boolean(result.conversationGates);
      void readHandshake();
      if (state.preview) workspace.load();
      render();
      refreshAll();
      if (state.view === 'records') records.load();
      if (!state.preview && state.view === 'pulse') loadPulseFacts();
      if (initialWhaleTarget) {
        const action = initialWhaleTarget;
        initialWhaleTarget = null;
        await openWhaleTarget(action);
      }
    }).catch(error => {
      if (state.disposed) return;
      catalogStatus = 'catalog-failed';
      catalogReason = String(error?.message ?? error);
      if (!projectWorkbench || state.projectKey) state.error = catalogReason;
      render();
    }).finally(() => { catalogFlight = null; });
    return catalogFlight;
  }
  void loadCatalog();
  function setHostActivity(activity) {
    const changed = state.hostActivity !== activity;
    if (changed && activity === 'running' && observedSessionEnd != null) awaitingObservedTerminal = true;
    state.hostActivity=activity;
    if (changed && projectWorkbench && (state.view==='overview' || state.view==='conversations')) render();
    const status=shell.querySelector('[data-host-activity]');
    if(status){
      status.textContent=hostActivityText.get(activity)??'';
      status.hidden=!status.textContent;
      status.toggleAttribute('data-atlas-running', activity==='running'&&options.isVisible?.()!==false&&!document.hidden);
      if (changed) {
        delete status.dataset.motion;
        if (!status.hidden) showMotion(status, 'status');
      }
    }
  }
  function setHostFullscreen(fullscreen) {
    hostFullscreen = fullscreen;
    const control = shell.querySelector('[data-action="host-fullscreen"]');
    if (!control) return;
    control.hidden = typeof fullscreen !== 'boolean';
    control.textContent = fullscreen ? (narrowFullscreen?.matches?'返回对话':'返回对话分栏') : '全屏工作台';
  }
  function setHostVisibility() {
    ide?.fileVisibilityChanged(options.isVisible?.() !== false);
    if (!readVisible()) {
      ide?.suspendNativeConversations();
      syncMascot();
    }
    else if (ide && state.open) render();
    refresher.sync();
  }
  function refreshHostProjectContext() {
    if (state.open && !state.disposed && state.view === 'overview' && readVisible()) render();
  }
  return {dispose(){state.disposed=true;state.request++;whale?.destroy();activityInbox.reset();pulseFactsReader.invalidate();refresher.dispose();ide?.dispose();studio?.dispose();workspace.dispose();lifecycle.invalidate();particles?.dispose();palette?.dispose();cancelAnimationFrame(pointerFrame);clearTimeout(toastTimer);records.dispose();unsub.forEach(f=>f?.());container.remove()},setHostActivity,setHostFullscreen,setHostVisibility,setHostCollaboration,refreshHostProjectContext,openWhaleTarget,getState:()=>({...state}),element:container,whenStylesReady};
}
