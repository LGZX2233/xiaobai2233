import { escape, exactRef, formatTime, list, pendingHostTodo, pendingWorkResultOptions } from './format.js';
import { workLearningEvidence } from '../cognitive-views.js';
import { workIssueEvidence } from '../project-issues.js';
import { branchTitles, buildWorkVm, businessVersion, cleanBusinessTitle, readBoundModuleConversationRows, readModuleConversationRows } from './vm.js';
import { renderDeepVerificationDrawer, renderSemanticButton, renderWorkStageHeader } from './components.js';
import { renderLightTrack, renderWorkReceiptButton } from './execution.js';
import { actionButton, unavailableState } from './shell.js';
import { renderPhaseApprovalNotice } from './phase-approval.js';
import { renderWorkContinuation } from './work-continuation.js';

const ide = action => 'module-ide:ide:' + action;
const enc = encodeURIComponent;

export function renderWork(ui) {
  const focus = ui.state.focus ?? {};
  const vm = buildWorkVm(ui, focus.id);
  if (!vm && focus.level === 'work' && ui.data.readState().status === 'available') {
    const page = ui.data.directory?.({kind:'work-context', workId:focus.id});
    if (page?.status === 'loading') return '<p role="status">正在读取这项工作…</p>';
  }
  if (!vm) return unavailableState('这项工作暂不可读', {
    reason:'当前项目没有返回这项工作的记录。',
    action:actionButton('返回项目主页','ide:surface:overview',{kind:'secondary'}),
  });
  const id = enc(vm.id);
  const sessionPage = vm.work.directoryOnly ? ui.data.workSessionDirectory(vm.id) : null;
  const sessions = vm.work.directoryOnly ? sessionPage.items.map(row =>
    ({...row, displayTitle:ui.personal.label(row.sessionId) || ui.data.sessionOf(row.sessionId)?.title || row.sessionId})) :
    vm.module ? (ui.nativeEnabled ? readBoundModuleConversationRows(ui, vm.module.id, vm.work)
    : readModuleConversationRows(ui, vm.module.id).filter(row => row.workId === vm.id)) : vm.sessions;
  const coverage = ui.data.projection()?.coverage?.truncated;
  const sessionsPartial = !vm.work.directoryOnly && (coverage === true ||
    list(coverage).some(kind => ['sessions', 'boundSessions', 'project_work_native_binding'].includes(kind)));
  const action = ui.ctx.canCreateConversation && vm.work.disposition === 'open'
    ? {label:'新建工作对话',action:ide('studio:conversation-new:' + id),semantic:'subtle',iconName:'plus'} : null;
  const canPickNative = vm.work.disposition === 'open' &&
    (ui.capability('bind-work-conversation') || (!ui.nativeEnabled &&
      ui.data.availableNativeSessions({ moduleId: vm.module?.id, workId: vm.id }).length > 0));
  const pickAction = canPickNative
    ? {label:'接入原生对话',action:ide('pick-native-session:' + id),semantic:'subtle',iconName:'plus'} : null;
  const { fixed, current, creationOnly } = vm.view.version;
  const projectId = ui.data.scope()?.projectId;
  const stage = {...vm.stage,crumbs:[],blocker:null,primaryAction:null,secondaryActions:[],
    version:exactRef(fixed, projectId, 'business_requirement') && {...vm.stage.version, creationOnly,
      fixedTag:businessVersion(fixed, fixed.revision_id),
      currentTag:businessVersion(current, current?.revision_id ?? '新版'),
      compareLabel:creationOnly ? '对照创建时与现行版' : '对照并处置变更'},
    trackBadge:{...vm.stage.trackBadge,label:vm.track.mode === 'formal' ? '并行验证' : vm.track.mode === 'preparing' ? '准备并行验证' : '轻量推进'}};
  return `<div class="ide-surface desk-canvas desk-work-details" data-surface="work" data-work-id="${escape(vm.id)}">
    ${renderWorkStageHeader(stage)}
    ${renderTaskContext(ui, vm.work)}
    ${renderWorkContinuation(ui, vm.work)}
    ${renderPhaseApprovalNotice(ui, vm.work, { pendingOnly: true })}
    ${vm.work.directoryOnly ? '' : renderWorkConfirmation(ui, vm)}
    <section class="desk-flow-panel">
      <header class="desk-panel-title"><h2>本工作对话</h2><div class="desk-panel-actions">
        ${pickAction ? renderSemanticButton(pickAction) : ''}${action ? renderSemanticButton(action) : ''}
        ${renderSemanticButton({label:'准备交接内容',action:ide('handoff:' + id),semantic:'subtle'})}
      </div></header>
      ${sessions.length ? `<ul class="desk-work-directory">${sessions.map(row => `<li>${renderSemanticButton({
        label:row.displayTitle,action:ide('open-conversation:' + enc(row.sessionId)),
        extra:`data-module-id="${escape(vm.work.moduleId)}" data-work-id="${escape(vm.id)}"${row.attemptId ? ' data-attempt-id="' + escape(row.attemptId) + '"' : ''}`,
      })}${!ui.nativeEnabled && ui.ctx.host?.openSession ? renderSemanticButton({
        label:'打开原对话',action:ide('native-session:' + enc(row.sessionId)),semantic:'subtle',iconName:'external',
      }) : ''}${!ui.nativeEnabled && (ui.ctx.host?.revealConversation || ui.ctx.showHostConversation) && row.sessionId === ui.ctx.currentConversationId ? renderSemanticButton({
        label:'在面板查看',action:ide('dock-reveal-native:' + enc(row.sessionId)),semantic:'subtle',
      }) : ''}</li>`).join('')}</ul>` : vm.work.directoryOnly && sessionPage?.status !== 'complete' ?
        '<p>关联对话目录尚未读回。</p>' : sessionsPartial ?
        '<p>关联对话目录尚未读全。</p>' : `<p>这项工作还没有关联对话。${ui.nativeEnabled || action || pickAction ? '' : ' 可先准备交接，在原生对话中继续。'}</p>`}
      ${sessionPage?.status === 'loading' ? '<p role="status">正在读取关联对话…</p>' : ''}
      ${['more','error','unverified'].includes(sessionPage?.status) ? renderSemanticButton({
        label:sessionPage.status === 'more' ? '读取更多关联对话' : '重新读取关联对话', action:ide('load-work-sessions:' + id), semantic:'subtle'
      }) : ''}
    </section>
    ${vm.track.mode === 'formal' ? `<section class="desk-flow-panel" data-mode="formal">
      <header class="desk-panel-title"><h2>已进入正式执行</h2></header>
      <p>${escape(vm.track.stepSummary)}。${sessions.length ? '在上方打开具体对话查看执行泳道。' : '关联对话可用后，可从上方的本工作对话查看执行泳道。'}</p></section>` : renderLightTrack(ui, vm, vm.track.mode)}
    ${renderWorkNote(vm)}${renderWorkResults(ui, vm)}
    ${renderDeepVerificationDrawer({ objectKey:vm.objectKey,layer3:vm.layer3,title:'查看技术凭证' })}
  </div>`;
}

export function renderTaskContext(ui, work) {
  if (!work?.formalBinding?.taskRef || typeof ui.ctx.renderContext !== 'function') return '';
  const read = ui.state.contextRead?.workId === work.id ? ui.state.contextRead : null;
  const action = renderSemanticButton({
    label:'读取任务材料', action:ide('read-context:' + enc(work.id)), semantic:'subtle',
    extra:`data-ide-focus-key="read-context:${escape(work.id)}" data-ide-retain-selection`,
  });
  const recovery = read?.denied && ui.ctx.openProjectManagementSession
    ? renderSemanticButton({label:'打开项目管理会话',action:ide('project-management-session'),semantic:'subtle'}) : '';
  return `<div class="desk-task-context">${action}<div role="status">
    ${read?.card ? `<p data-task-context-result tabindex="-1">已读取任务材料 · 登记任务 ${escape(work.formalBinding.taskRef.object_id)} · 快照 #${escape(read.watermark)}</p>
      <pre class="ide-record-text" tabindex="0" aria-label="任务材料正文">${escape(read.card)}</pre>` :
    read?.text ? '<p data-task-context-result tabindex="-1">' + escape(read.text) + '</p>' : ''}
  </div>${recovery}</div>`;
}

export function renderWorkNote(vm) {
  const open = vm.note || vm.savedState.focusKey === 'note:' + vm.id;
  return `<details class="desk-flow-panel desk-work-note"${open ? ' open' : ''}>
    <summary>工作便笺${vm.note ? ' · 已暂存' : ''}</summary>
    <label class="ide-draft-box">
      <span class="ide-field-label">本机便笺</span>
      <textarea rows="3" maxlength="8000" data-ide-note="${escape(vm.id)}" data-ide-object="${escape(vm.objectKey)}"
        data-ide-focus-key="note:${escape(vm.id)}" placeholder="记录待核对的问题或准备交接的发现…">${escape(vm.note)}</textarea>
    </label>
  </details>`;
}

export function renderWorkBasis(ui, { work, view }) {
  const { fixed, changed, current, creationOnly } = view.version;
  const projectId = ui.data.scope()?.projectId;
  const fixedReadable = exactRef(fixed, projectId, 'business_requirement');
  const readableChange = changed && fixedReadable && exactRef(current, projectId, 'business_requirement');
  return `<dl class="desk-work-basis"><div${readableChange ? ' data-basis-changed' : ''}><dt>${creationOnly ? '创建时项目需求' : '所据项目需求'}</dt>
    <dd>${fixedReadable ? escape(businessVersion(fixed, fixed.revision_id)) +
      (creationOnly ? ' · 实际固定版待核对' : '') : '固定版待核对'}
    ${readableChange ? '<span class="desk-confirmation-version-change"> · 项目已更新至' +
      escape(businessVersion(current, current.revision_id)) + '</span>' + renderSemanticButton({
      label: creationOnly ? '对照创建时与现行版' : '对照并处置变更',
      action: ide('open-work-diff:' + enc(work.id)), semantic: 'subtle', iconName: 'versions',
    }) : ''}</dd></div>
  </dl>`;
}

export function renderWorkConfirmation(ui, vm, { session, attemptId, includeBasis = true } = {}) {
  const { work, view, track } = vm;
  const projectId = ui.data.scope()?.projectId;
  const read = ui.data.readState();
  const fresh = !read.stale && read.status === 'available';
  const coverage = ui.data.projection()?.coverage?.truncated;
  const partial = coverage === true || list(coverage).some(kind => ['project_work_source', 'project_outcome_review'].includes(kind));
  const canConfirm = fresh && work.disposition === 'open' && ui.capability('confirm-work-result') && ui.ctx.isWriteScopeCurrent?.() !== false;
  const sources = view.sources.filter(source => (!source.workId || source.workId === work.id) &&
    (!session || source.sessionId === session.sessionId));
  const recordControl = (label, ref) => renderSemanticButton({
    label, action: ide('read-record:' + enc(JSON.stringify(ref))), semantic: 'subtle',
  });
  const sourceRows = sources.filter(source => exactRef(source.ref, projectId, 'project_work_source') &&
    /^[a-f0-9]{64}$/.test(source.ref.digest)).map(source => {
    const options = pendingWorkResultOptions(work, source);
    const label = options.map(path => path ?? '会话文字成果').join('、');
    return `<li><div><strong>${escape(cleanBusinessTitle(source.title || source.note, '已关联回合'))}</strong>
      <span>事件 #${escape(source.startSeq ?? '—')}–${escape(source.endSeq ?? '—')}${label ? ' · ' + escape(label) : ''}</span></div>
      <div class="desk-panel-actions">${typeof ui.ctx.readRecord === 'function' ? recordControl('查看回合依据', source.ref) :
        '<span>回合正文当前不可读</span>'}
      ${canConfirm && options.length ? renderSemanticButton({label:'确认这项成果',
        action:ide('studio:confirm:' + enc(work.id) + ':' + enc(source.id ?? source.ref.object_id)),
        semantic:'primary',iconName:'check'}) : ''}</div></li>`;
  });
  const titles = branchTitles(track.strategies);
  const receipts = track.strategies.flatMap(lane => lane.attempts
    .filter(attempt => !attemptId || attempt.id === attemptId)
    .flatMap(attempt => list(attempt.receipts ?? (attempt.receiptRef ?
      [{ ref:attempt.receiptRef, verdict:attempt.verdict, items:attempt.checkItems }] : []))
      .filter(receipt => exactRef(receipt.ref, projectId))
      .map(receipt => ({ lane, attempt, receipt }))));
  const failed = receipts.find(({ receipt }) => receipt.verdict === 'fail');
  const hostResults = ui.data.results();
  const turn = fresh && !hostResults.stale ? list(hostResults.items).find(item => sources.some(source =>
    source.sessionId === item.sessionId && source.endSeq === item.endSeq) && pendingHostTodo(item)) : null;
  const todo = pendingHostTodo(turn);
  const wait = work.waitingOn;
  const step = work.nextStep;
  const waitOwner = wait?.moduleId ? ui.data.moduleOf?.(wait.moduleId)?.name : '';
  const owner = wait?.label ? wait.owner ?? waitOwner : step?.owner;
  const failedAction = failed ? (failed.lane.unlinked ? '核对尝试 ' + failed.attempt.id + ' 的归属与未通过的检查。'
    : '核对「' + titles.get(failed.lane.id) + '」中尝试 ' + failed.attempt.id + ' 未通过的检查。') : '';
  const workAction = [wait?.label || step?.label, wait?.reason].filter(Boolean).join('。');
  const waiting = (attemptId ? failedAction : workAction || failedAction) ||
    (todo ? '来源回合留下的待办 · ' + todo : '');
  const waitingOwner = !attemptId && workAction ? owner : '';
  const needsReceipt = Boolean(failedAction && (attemptId || !workAction));
  const readableRecordScope = { ...work, sources, boundSessions: [] };
  const attachedEvidence = fresh && sources.length ? workIssueEvidence({ page:hostResults, work:readableRecordScope }) +
    workLearningEvidence({ learning:ui.data.learning(), work:readableRecordScope, hideEmpty:true }) : '';
  const canAttach = fresh && work.disposition === 'open' && ui.capability('attach-work-source') && ui.ctx.isWriteScopeCurrent?.() !== false;
  const receiptFacts = receipts.map(({ lane, attempt, receipt }) => {
    const receiptItems = list(receipt.items);
    const tone = receipt.verdict === 'fail' ? 'bad' : receipt.verdict === 'pass' ? 'ok' : 'muted';
    const scope = [lane.unlinked ? '分支归属待核对' : titles.get(lane.id), '尝试 ' + attempt.id,
      attempt.isRetry ? '重试' : ''].filter(Boolean).join(' · ');
    return `<li class="desk-work-receipt" data-confirmation-attempt="${escape(attempt.id)}"><details>
    <summary><span><strong>${escape(scope)}</strong><span>独立检查回执</span></span>
      <span class="desk-receipt-status" data-tone="${tone}">${tone === 'bad' ? '未通过' : tone === 'ok' ? '通过' : '结论待核对'}</span></summary>
    ${attempt.fixedRev ? `<p>执行任务版本 ${escape(attempt.fixedRev)}</p>` : ''}
    ${receiptItems.length ? `<ul>${receiptItems.map(check => `<li><div><strong>${escape(check.criterion || check.label || check.sampleId || check.itemId || check.id || '检查项')}</strong>
      <span>${escape([['预期', check.expected], ['实际', check.observed]].filter(([,value]) =>
        ['string', 'number', 'boolean'].includes(typeof value)).map(([label,value]) => label + ' ' + value).join(' · '))}</span>
      ${check.reason ? `<span>${escape(check.reason)}</span>` : ''}</div></li>`).join('')}</ul>` : '<p>回执检查项待读取。</p>'}
    <p class="desk-work-receipt-ref">回执 ${escape(receipt.ref.object_id)} · ${escape(receipt.ref.revision_id)}</p>
    ${typeof ui.ctx.readRecord === 'function' ? renderWorkReceiptButton(receipt.ref, attempt.id) : ''}
    </details></li>`;
  });
  return `<section class="desk-flow-panel desk-work-confirmation" aria-label="核对成果" data-work-confirmation>
    <header class="desk-panel-title"><h2 tabindex="-1">核对成果</h2></header>
    <div class="desk-confirmation-next" data-tone="${needsReceipt ? 'bad' : waiting ? 'warn' : 'muted'}">
      <p><strong>未决事项</strong>${waitingOwner ? `<span>${escape(waitingOwner)}</span>` : ''}</p>
      <p>${escape(waiting || (attemptId ? '当前尝试暂无已登记的后续事项。' : '当前记录未提供待验事项。'))}</p>
      ${needsReceipt ? `<button type="button" class="ide-sem-btn" data-semantic="subtle"
        data-confirmation-open-check="${escape(failed.attempt.id)}">打开未通过的回执</button>` : ''}</div>
    ${includeBasis ? renderWorkBasis(ui, vm) : ''}
    ${fresh ? '' : '<p>显示上次读取的记录。请刷新后再核对。</p>'}
    ${partial ? '<p>本次只读到部分成果或来源。</p>' : ''}
    ${sourceRows.length ? `<div class="desk-confirmation-sources"><h3>关联回合</h3><ul>${sourceRows.join('')}</ul></div>` :
      `<p>${session ? '这段对话' : '这项工作'}尚无可读的成果来源回合。</p>
        ${canAttach ? renderSemanticButton({ label:'关联已有回合', action:ide('studio:attach:' + enc(work.id)), semantic:'subtle' }) : ''}`}
    ${receiptFacts.length ? `<div class="desk-confirmation-sources"><h3>${attemptId ? '当前尝试回执' : '本工作的检查回执'}</h3><ul>${receiptFacts.join('')}</ul></div>` : ''}
    ${attachedEvidence}
  </section>`;
}

export function renderWorkResults(ui, vm, { hideActions = false } = {}) {
  if (vm.work.directoryOnly) return '<section class="desk-flow-panel"><h2>成果与来源</h2><p>此工作目录未提供成果和来源回合正文。</p></section>';
  const {outcomes,sources} = vm.view;
  const id = enc(vm.id);
  return `<details class="desk-flow-panel desk-work-results">
    <summary>成果与来源 <span>${outcomes.length} 项成果 · ${sources.length} 条来源</span></summary>
    ${hideActions ? '' : `<div class="desk-panel-actions">
      ${vm.work.disposition === 'open' && vm.track.mode === 'light' && ui.capability('end-work') ? renderSemanticButton({
        label:'标记工作完成',action:ide('end-work:' + id),semantic:'subtle',
      }) : ''}
    </div>`}
    ${outcomes.length ? `<ul>${outcomes.map(out => `<li><strong>${escape(out.label || out.artifactPath || '已确认成果')}</strong>
      ${renderProofSummary(out.proof)}
      ${out.note ? `<p>${escape(out.note)}</p>` : ''}${out.observedAt ? `<time>${escape(formatTime(out.observedAt))}</time>` : ''}
      </li>`).join('')}</ul>` :
      '<p>暂无已确认的工作成果。</p>'}
    ${sources.length ? `<ul>${sources.map(source => {
      const row = ui.data.sessionOf(source.sessionId);
      return `<li><strong>${escape(cleanBusinessTitle(ui.personal.label(source.sessionId) || row?.title, '来源对话'))}</strong>
        <span>第 ${escape(source.startSeq ?? '—')}–${escape(source.endSeq ?? '—')} 回合</span>
        ${source.note || source.title ? `<p>${escape(source.note ?? source.title)}</p>` : ''}
        ${ui.ctx.host?.openSession && source.sessionId ? renderSemanticButton({
          label:'打开原对话',action:ide('native-session:' + enc(source.sessionId)),semantic:'subtle',iconName:'external',
        }) : ''}</li>`;
    }).join('')}</ul>` : '<p>尚未关联来源回合。</p>'}
  </details>`;
}

function renderProofSummary(proof) {
  if (!proof) return '';
  const conclusions = { verified:'已证实', not_met:'未达到要求', needs_followup:'待复验' };
  const conclusion = conclusions[proof.conclusion];
  if (!conclusion) return '';
  return `<p class="desk-proof-summary"><strong>${conclusion}</strong>
    ${escape(proof.targetLabel || proof.targetId)} · ${escape(businessVersion(proof.requirementRef, proof.requirementRef?.revision_id))}</p>
    ${proof.observation ? `<p>${escape(proof.observation)}</p>` : ''}`;
}

export function bindAfterRender(_ui, root) {
  const panel = root?.querySelector('[data-work-confirmation]');
  const jump = panel?.querySelector('[data-confirmation-open-check]');
  if (!jump) return;
  jump.onclick = () => {
    const receipt = [...panel.querySelectorAll('[data-confirmation-attempt]')].find(row =>
      row.dataset.confirmationAttempt === jump.dataset.confirmationOpenCheck && row.querySelector('[data-tone="bad"]'));
    const details = receipt?.querySelector('details');
    const summary = details?.querySelector('summary');
    if (!summary) return;
    details.open = true;
    summary.scrollIntoView({block:'start', inline:'nearest'});
    summary.focus({preventScroll:true});
  };
}
