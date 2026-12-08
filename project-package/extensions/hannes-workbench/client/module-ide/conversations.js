import { escape, exactRef, list, modulePathText, sameRef } from './format.js';
import { buildLayer3Verification, buildWorkVm, businessVersion, cleanBusinessTitle, readModuleConversationRows, resolveConversationScene } from './vm.js';
import { circuitWorkMode, contextCategory, readCollaboration, renderCircuitWork, renderCollaborationDenial, renderLightTrack } from './execution.js';
import { renderTaskContext, renderWorkBasis, renderWorkConfirmation, renderWorkNote, renderWorkResults } from './work.js';
import { renderDeepVerificationDrawer, renderSemanticButton, renderWorkStageHeader } from './components.js';
import { actionButton, loadingState, unavailableState } from './shell.js';
import { renderPhaseApprovalNotice } from './phase-approval.js';
import { governanceLabels } from './governance.js';
import { handoffSaveButton } from './cross-platform-handoff.js';

const ide = action => 'module-ide:ide:' + action;
const enc = encodeURIComponent;

export function workspaceEntryNames(scan) {
  return [...new Set(list(scan?.entries).map(entry => typeof entry === 'string' ? entry : entry?.name ?? entry?.path)
    .filter(name => typeof name === 'string' && name.trim()))];
}

function discoveryGuide(scan) {
  if (!scan?.hasExistingFiles) {
    return `<ol class="desk-discovery-questions">
      <li><strong>核心交付与边界</strong><p>谁会在什么场景使用它？第一版要交付什么？</p></li>
      <li><strong>模块分工</strong><p>需要哪些部分配合？各自负责什么？</p></li>
      <li><strong>完成标准</strong><p>看到什么结果，你就愿意验收？</p></li></ol>`;
  }
  const names = workspaceEntryNames(scan);
  const directories = new Set(list(scan.entries).filter(entry => entry?.kind === 'dir').map(entry => entry.name));
  const preview = names.slice(0, 6);
  const count = Number.isSafeInteger(scan.fileCount) && scan.fileCount >= names.length ? scan.fileCount : null;
  const readme = typeof scan.readme === 'string' && scan.readme;
  return `<h3>当前工作区</h3><p>工作区顶层${count === null ? '已有文件或目录' : `共有 ${count} 项`}。${readme ? `可从 <code>${escape(readme)}</code> 了解项目。` : ''}</p>
    ${preview.length ? `<ul class="desk-discovery-entries" aria-label="顶层目录与文件示例">${preview.map(name => `<li><code>${escape(name)}${directories.has(name) ? '/' : ''}</code></li>`).join('')}</ul>` : ''}`;
}

function publishedDiscussionLinks(ui, requirement) {
  const {data, state, personal} = ui;
  const projection = data.projection();
  if (!exactRef(requirement?.ref, projection?.projectId, 'business_requirement')) return '';
  const index = data.moduleIndex();
  const groups = index.rows.filter(module => !module.archived && exactRef(module.ref, projection.projectId, 'business_module') &&
    sameRef(module.requirementRef, requirement.ref));
  const draft = projection.requirementDraft;
  const adoptedHere = draft?.sessionId === state.selectedSessionId && draft.state === 'adopted' &&
    exactRef(draft.ref, projection.projectId, 'business_requirement_draft') && sameRef(requirement.adoptedDraftRef, draft.ref);
  const works = data.works().filter(work => exactRef(work.ref, projection.projectId, 'project_work') &&
    sameRef(work.basisRef, requirement.ref));
  const rows = works.length ? conversationStatusRows(data, projection, works) : [];
  labelConversationRows(rows, personal, index.byId);
  const linksByWork = new Map();
  for (const row of rows) {
    for (const link of row.links) {
      if (!link.target) continue;
      const work = link.outcome.work;
      if (!linksByWork.has(work.id)) linksByWork.set(work.id, []);
      linksByWork.get(work.id).push(renderSemanticButton({label:'对话 · ' + row.displayTitle,
        action:ide('open-conversation:' + enc(row.sessionId)), extra:link.target, semantic:'subtle'}));
    }
  }
  const workRow = work => `<li>${renderSemanticButton({label:'工作 · ' + cleanBusinessTitle(work.title, '工作详情'),
    action:ide('open-work-details:' + enc(work.id)), semantic:'subtle'})}
    ${linksByWork.get(work.id)?.join('') ?? ''}</li>`;
  const inGroup = new Set(groups.map(module => module.id));
  const other = works.filter(work => !inGroup.has(work.moduleId));
  return `<section class="desk-discussion-links" aria-label="按本版需求开展的工作">
    <h3>本版分工与工作</h3>
    ${adoptedHere ? '<p>已发布需求引用了本对话的方案。</p>' : ''}
    ${groups.length || other.length ? `<ul>${groups.map(module => {
      const work = works.filter(item => item.moduleId === module.id);
      return `<li>${renderSemanticButton({label:modulePathText(module, index.byId),action:ide('open-module:' + enc(module.id)),semantic:'subtle'})}
        ${module.responsibility ? `<p>${escape(module.responsibility)}</p>` : ''}
        ${work.length ? `<ul>${work.map(workRow).join('')}</ul>` : ''}</li>`;
    }).join('')}${other.map(workRow).join('')}</ul>` : '<p>已读取的记录中，尚未找到使用本版需求的模块或工作。</p>'}
  </section>`;
}

export function renderConversations(ui) {
  const { data, state, personal } = ui;
  const projection = data.projection();
  if (!projection && data.readState().loading) return loadingState('正在读取对话与最近回合…');
  if (!state.selectedSessionId) return renderConversationDirectory(ui);
  if (state.focus?.projectIntake) {
    const material = projection?.intake;
    if (!ui.canDiscussProject || !state.selectedSessionId ||
        (!ui.nativeProjectPanel && state.selectedSessionId !== ui.ctx.currentConversationId && !ui.nativeEmbedFor?.(state.selectedSessionId))) {
      return unavailableState('项目对话暂不可读', { action: sceneExit({}) });
    }
    if (ui.nativeProjectPanel) {
      const requirement = data.requirement();
      const hasBasis = Boolean(requirement || material);
      return `<div class="ide-surface desk-canvas desk-project-notes" data-surface="conversations" data-conversation-session="${escape(state.selectedSessionId)}">
        <section class="desk-conversation-context" aria-label="本项目的讨论依据" data-desk-reading-region>
          <h2 tabindex="-1" data-desk-reading-target="context">讨论依据</h2>
          ${requirement ? `<h3>已发布需求 · ${escape(requirement.title || '项目需求')}</h3><small>${escape(businessVersion(requirement.ref))}</small>
            ${requirement.goal || requirement.text ? `<p>${escape(requirement.goal || requirement.text)}</p>` : ''}
            ${actionButton('查看完整需求', 'ide:open-requirement', {kind:'secondary'})}` : ''}
          ${publishedDiscussionLinks(ui, requirement)}
          ${material ? `<h3>项目手记</h3><blockquote>${escape(material.text || '已引用原会话材料。')}</blockquote>` : ''}
          ${hasBasis ? '' : '<p>项目尚未发布需求。讨论形成方案后，你可以在对话中审阅并批准。</p>'}
          <button type="button" class="desk-reading-jump" data-desk-reading-jump="transcript">返回对话记录 ↑</button>
          <button type="button" class="desk-note-return" data-action="${ide('surface:overview')}">返回项目主页 <span aria-hidden="true">↗</span></button>
        </section></div>`;
    }
    return `<div class="ide-surface desk-canvas desk-project-notes" data-surface="conversations" data-conversation-session="${escape(state.selectedSessionId)}">
      <section class="desk-conversation-context${material ? '' : ' desk-discovery-guide'}" aria-label="${material ? '项目原始需求' : '项目梳理指引'}" data-desk-reading-region>
      <h2 tabindex="-1" data-desk-reading-target="context">${material ? '项目原话' : '项目梳理指引'}</h2>
      ${material ? `<blockquote>${escape(material.text || '已引用原会话材料。')}</blockquote>` :
        `<p>当前通过对话直接梳理项目。</p>${discoveryGuide(ui.ctx.hostWorkspaceScan)}`}
      <button type="button" class="desk-reading-jump" data-desk-reading-jump="transcript">返回对话记录 ↑</button>
      <button type="button" class="desk-note-return" data-action="${ide('surface:overview')}">返回项目主页 <span aria-hidden="true">↗</span></button></section></div>`;
  }
  const {moduleId,workId,attemptId} = state.focus ?? {};
  const scene = resolveConversationScene(ui, state.selectedSessionId, {moduleId,workId,attemptId});
  if (!scene) return unavailableState('当前对话暂不可读', {
    reason:'请确认当前会话有权读取这段对话。',
    action:sceneExit({moduleId}),
  });
  const {session,work} = scene;
  const key = 'conversation:' + session.sessionId;
  const vm = work ? buildWorkVm(ui, work.id, {objectKey:key}) : null;
  const formal = vm && circuitWorkMode(vm.track) === 'formal';
  const ownVersion = session.bindingEvidence?.basisRef ?? session.fixedBasisRef;
  const bindingRef = session.bindingEvidence?.bindingRef ?? session.bindingRef ?? session.ref;
  const id = enc(work?.id ?? '');
  const basisLabel = ownVersion ? '对话依据' + businessVersion(ownVersion, '已登记版本') :
    '这段对话还没有登记需求版本。';
  const workTitle = work && (vm?.stage.title ?? cleanBusinessTitle(work.title, '关联工作'));
  const title = workTitle && (formal || workTitle !== session.displayTitle) ? workTitle : '工作上下文';
  const modules = formal && data.moduleIndex().byId;
  const owner = modules && modules.get(scene.moduleId);
  const context = `<section class="desk-conversation-context desk-flow-panel" aria-label="对话工作上下文" data-component="WorkStageHeader" data-desk-reading-region>
    <header class="desk-context-head">
      ${owner ? `<p class="desk-context-module">${escape(modulePathText(owner, modules))}</p>` : ''}
      <h2 tabindex="-1" data-desk-reading-target="context">${escape(title)}</h2>
      ${scene.attemptId ? '<span>执行分支对话</span>' : ''}
      <button type="button" class="desk-reading-jump" data-desk-reading-jump="transcript">返回对话记录 <span aria-hidden="true">↑</span></button>
    </header>
    ${vm?.view.goal || session.purpose ? `<p class="desk-context-goal">${escape(vm?.view.goal || session.purpose)}</p>` : ''}
    ${formal ? renderWorkBasis(ui, vm) : vm ? '' : `<p class="desk-context-basis">${escape(basisLabel)}</p>`}
    ${ui.canDiscussProject ? actionButton('项目对话', 'ide:project-discussion', {kind:'secondary'}) : ''}
    ${renderTaskContext(ui, work)}
    ${renderPhaseApprovalNotice(ui, work)}
    ${work?.disposition === 'open' ? `<div class="desk-panel-actions">
      ${ui.capability('attach-work-source') ? renderSemanticButton({
        label:'关联已有回合',action:ide('studio:attach:' + id),semantic:'subtle',
      }) : ''}
      ${vm?.track.mode === 'light' && ui.capability('end-work') ? renderSemanticButton({
        label:'结束任务',action:ide('end-work:' + id),semantic:'subtle',
      }) : ''}
      ${!ui.nativeEnabled && !ui.capability('confirm-work-result') && !ui.capability('attach-work-source') ? '<p class="desk-module-empty">当前连接可查看成果与回合。可复制交接材料，在有权限的会话继续。</p>' : ''}
    </div>` : ''}
  </section>`;
  const layer3 = vm?.layer3 ?? buildLayer3Verification(ui, {
    open:Boolean(personal.objectState(key).l3Open),
    refs:bindingRef ? [{label:'对话登记记录',ref:bindingRef}] : [],
    machineIds:[{label:'原对话编号',id:session.sessionId,ref:bindingRef}],
  });
  const track = vm ? renderCircuitWork(ui, vm, scene) : renderLightTrack(ui, null, 'light', scene);
  const confirmation = vm ? renderWorkConfirmation(ui, vm, { session, attemptId: scene.attemptId, includeBasis: !formal }) : '';
  return `<div class="ide-surface desk-canvas desk-conversation-canvas" data-surface="conversations" data-circuit-canvas
    data-conversation-session="${escape(session.sessionId)}" data-module-id="${escape(scene.moduleId)}">
    ${context}
    ${formal ? track + confirmation : confirmation + track}
    ${vm ? renderWorkNote(vm) + renderWorkResults(ui, vm, { hideActions: true }) : ''}
    ${renderDeepVerificationDrawer({objectKey:key,layer3,title:'查看技术凭证'})}
  </div>`;
}

function sceneExit({moduleId}) {
  return moduleId ? actionButton('返回模块','ide:open-module:' + enc(moduleId),{kind:'secondary'})
    : actionButton('返回项目主页','ide:surface:overview',{kind:'secondary'});
}

function renderConversationDirectory(ui) {
  const {data, personal} = ui;
  const read = data.readState();
  const projection = data.projection();
  if (read.forbidden || !projection) return unavailableState('项目对话暂不可读', {
    reason: read.reason, action: actionButton('重新读取', 'ide:refresh', {kind:'secondary'}),
  });
  const rows = conversationStatusRows(data, projection);
  labelConversationRows(rows, personal, data.moduleIndex().byId);
  const coverage = projection.coverage?.truncated;
  const executionCoverage = data.workspace()?.coverage?.truncated;
  const partial = coverage === true || executionCoverage === true ||
    list(coverage).some(field => ['project_work', 'works', 'project_work_native_binding'].includes(field)) ||
    list(executionCoverage).some(field => ['task', 'attempt'].includes(field));
  return `<div class="ide-surface desk-canvas desk-conversation-canvas" data-surface="conversations" data-conversation-status>
    ${renderWorkStageHeader({objectKind:'conversation',title:'对话执行状态'})}
    <section class="desk-conversation-status" aria-label="已读取的对话状态">
      <p>${read.stale ? '上次读取' : '已加载范围'} · 水位 #${escape(projection.asOf)} · ${rows.length} 段对话${partial ? ' · 工作或绑定范围部分读取' : ''}</p>
      ${!rows.length ? unavailableState('已读取范围内暂无对话',{action:sceneExit({})}) : `<table>
        <thead><tr><th scope="col">对话</th><th scope="col">工作与阶段</th><th scope="col">等待事项</th></tr></thead>
        ${rows.map(row => `<tbody data-directory-session="${escape(row.sessionId)}">${(row.links.length ? row.links : [null]).map((link, index) => `<tr>
          ${index === 0 ? `<th scope="rowgroup" rowspan="${row.links.length || 1}">${row.links.length <= 1 ? renderSemanticButton({
            label: row.displayTitle,
            action: ide('open-conversation:' + enc(row.sessionId)), extra: link?.target,
          }) : escape(row.displayTitle)}</th>` : ''}
          ${link ? `<td>${renderSemanticButton({label:cleanBusinessTitle(link.outcome.work.title, '未命名工作'),
            action:ide('open-work-details:' + enc(link.outcome.work.id)),extra:link.target,semantic:'subtle'})}
            <span>${escape(link.phase)}</span>${link.attempt ? `<small>${escape(link.attempt)}</small>` : ''}
            ${row.links.length > 1 && link.target ? renderSemanticButton({label:'打开此工作对话',
              action:ide('open-conversation:' + enc(row.sessionId)),extra:link.target,semantic:'subtle'}) : ''}</td>
            <td>${escape(link.owner)}${link.reason ? `<small>${escape(link.reason)}</small>` : ''}</td>` :
            '<td>工作关联待核对</td><td>待核对</td>'}
        </tr>`).join('')}</tbody>`).join('')}
      </table>`}
      ${partial && ui.ctx.fullProjectFinder ? '<button type="button" class="ide-btn" data-kind="tertiary" data-action="project-find">查分页工作目录</button>' : ''}
    </section>
  </div>`;
}

const attemptStatus = {
  planned: '已规划', starting: '启动中', running: '执行中', completed: '已结束', failed: '失败',
  cancelled: '已取消', interrupted: '已中断',
};

function labelConversationRows(rows, personal, modules) {
  for (const row of rows) {
    row.displayTitle = cleanBusinessTitle(personal.label(row.sessionId) || row.title, '未命名对话');
  }
  const qualifiers = [
    (_row, work) => modules.has(work?.moduleId) ? modulePathText(modules.get(work.moduleId), modules) : '',
    (_row, work) => cleanBusinessTitle(work?.title, ''),
    row => row.sessionId,
  ];
  for (const qualify of qualifiers) {
    const counts = new Map();
    for (const row of rows) counts.set(row.displayTitle, (counts.get(row.displayTitle) ?? 0) + 1);
    for (const row of rows) {
      if (counts.get(row.displayTitle) === 1) continue;
      const detail = qualify(row, row.links.length === 1 ? row.links[0].outcome.work : null);
      if (detail) row.displayTitle += ' · ' + detail;
    }
  }
}

function conversationStatusRows(data, projection, works = data.works()) {
  const rows = new Map(data.sessionIndex().filter(row => row.sessionId !== 'kernel-unbound')
    .map(row => [row.sessionId, { sessionId:row.sessionId, title:row.title, links:[] }]));
  for (const work of works) {
    const outcome = data.workOutcome(work);
    const phase = outcome.phaseLabel || (outcome.formal ? '正式工作阶段待核对' :
      work.disposition !== 'open' ? outcome.dispositionLabel : outcome.preparation ? '正式执行准备' : '日常协作');
    const recordedWait = work.waitingOn && outcome.waiting;
    const owner = recordedWait?.owner ?? (work.disposition === 'open' ? '未取得等待记录' : '—');
    const reason = recordedWait?.label;
    const module = data.moduleOf(work.moduleId);
    const add = (sessionId, attempt = null, scoped = false) => {
      const row = rows.get(sessionId) ?? { sessionId, title: '', links: [] };
      const target = scoped && module ? `data-module-id="${escape(module.id)}" data-work-id="${escape(work.id)}"` +
        (attempt ? ` data-attempt-id="${escape(attempt.objectRef.object_id)}"` : '') : '';
      row.links.push({ outcome, phase, owner, reason, target, attempt: attempt ? '尝试 · ' +
        (attemptStatus[attempt.status] ?? '状态待核对') : '' });
      rows.set(sessionId, row);
    };
    const bound = new Set(outcome.bound.filter(item => item.sessionId &&
      exactRef(item.ref, projection.projectId, 'project_work_native_binding')).map(item => item.sessionId));
    for (const sessionId of bound) add(sessionId, null, true);
    const task = data.taskOfWork(work);
    if (!sameRef(task?.task_ref, outcome.formal?.taskRef)) continue;
    const receiptSession = rows.get(task.conversationId);
    if (receiptSession && !bound.has(receiptSession.sessionId)) add(receiptSession.sessionId);
    for (const attempt of list(task.attempts)) {
      if (module && attempt.childSessionId && exactRef(attempt.objectRef, projection.projectId, 'attempt')) {
        add(attempt.childSessionId, attempt, true);
      }
    }
  }
  return [...rows.values()];
}

export function renderConversationTools(ui, {session, moduleId, work}) {
  if (!session?.sessionId) return '';
  const focusKey = 'session-label:' + session.sessionId;
  const nameOpen = ui.personal.objectState('conversation:' + session.sessionId).focusKey === focusKey;
  const suffix = moduleId ? ':' + enc(moduleId) : '';
  const origin = work ? `data-governance-origin-work="${escape(work.id)}"` : '';
  return `<section class="desk-conversation-tools" aria-label="当前对话的相关记录">
    <details${nameOpen ? ' open' : ''}>
      <summary>对话名称</summary>
      <label class="ide-draft-box"><span class="ide-field-label">本机备注名称</span>
      <input type="text" maxlength="80" value="${escape(ui.personal.label(session.sessionId))}"
        data-ide-session-label="${escape(session.sessionId)}" data-ide-focus-key="${escape(focusKey)}"></label>
    </details>
    <div class="desk-panel-actions">
      ${ui.canSaveCrossPlatformHandoff?.(session.sessionId) && (moduleId || ui.crossPlatformSessionOrigin?.(session.sessionId))
        ? handoffSaveButton('conversation') : ''}
      ${ui.proposalSources?.length ? renderSemanticButton({label:'从消息提出模块建议',action:ide('studio:module-proposal'),semantic:'subtle'}) : ''}
      ${[['versions','versions'],['skills','book'],['errors','warning']].map(([kind,iconName]) =>
        renderSemanticButton({label:governanceLabels[kind],action:ide('ontology:' + kind + suffix),semantic:'subtle',iconName,extra:origin})).join('')}
    </div>
  </section>`;
}

export function renderSessionHandoff(ui, scene) {
  if (!scene?.session || !scene?.moduleId) return '';
  const sessions = readModuleConversationRows(ui, scene.moduleId);
  const exchange = readCollaboration(ui, scene.moduleId, sessions, scene.session, {onlySession:true});
  const entries = [...list(scene.session.handoff?.items), ...exchange.packets].filter(entry => typeof entry.text === 'string' && entry.text.trim());
  const deduped = [...new Map(entries.map(entry => [entry.kind + '\u0000' + entry.text, entry])).values()];
  return `<section class="desk-session-handoff" aria-label="上下文交接包">
    <h3>上下文交接包</h3>
    ${deduped.length ? `<ul>${deduped.map(item => {
      const category = contextCategory(item.kind);
      return `<li data-tone="${category.tone}"><strong>${category.label}</strong><p>${escape(item.text)}</p></li>`;
    }).join('')}</ul>` : exchange.denied ? '' : `<p>${exchange.loading ? '正在读取交接包…' : '暂无可读的交接包。'}</p>`}
    ${renderCollaborationDenial(ui, sessions, exchange.denied)}
    ${deduped.length ? '<p class="desk-handoff-receipt">对方是否已读：暂不可知（请到原对话窗口确认）</p>' : ''}
  </section>`;
}

export function bindAfterRender() {}
