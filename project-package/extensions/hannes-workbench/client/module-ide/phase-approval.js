import { exactRef, escape, list, sameRef } from './format.js';
import { actionButton } from './shell.js';

const phase = 'approval_pending';
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hasPin = (ref, project, type) => exactRef(ref, project, type) && digest(ref.digest);

export function currentFormalTask(data, work) {
  const scope = data.scope();
  const read = data.readState();
  const workspace = data.workspace();
  const formal = work?.formalBinding;
  if (!scope || data.isPreview() || read.status !== 'available' || read.stale ||
      workspace?.projectId !== scope.projectId || workspace.storeId !== scope.storeId ||
      String(workspace.asOf) !== scope.asOf || work?.disposition !== 'open' ||
      !hasPin(work.ref, scope.projectId, 'project_work') || work.id !== work.ref.object_id ||
      !hasPin(formal?.ref, scope.projectId, 'project_work_formal_binding') || formal.ref.object_id !== work.id ||
      !hasPin(formal.taskRef, scope.projectId, 'task')) return null;
  const task = data.taskOfWork(work);
  if (!sameRef(formal.taskRef, task?.task_ref) || task.id !== formal.taskRef.object_id || task.phase !== formal.phase) return null;
  return task;
}

export function verifiedFormalSession(data, task) {
  if (!task?.conversationId) return null;
  const binding = list(data.workspace()?.conversations).find(row => row.id === task.conversationId);
  return binding?.bindingCoverage === 'verified' && binding.binding === 'verified' &&
    list(binding.taskIds).includes(task.id) ? binding : null;
}

export function frozenDeliveryCandidate(delivery, projectId) {
  const {snapshotRef, approval, verification} = delivery ?? {};
  if (!['pending', 'approved', 'rejected'].includes(approval?.state) || !hasPin(snapshotRef, projectId, 'delivery_snapshot') ||
      !hasPin(approval.objectRef, projectId, 'approval') || approval.snapshotId !== snapshotRef.object_id ||
      !hasPin(verification?.attemptRef, projectId, 'attempt') ||
      !hasPin(verification?.candidateRef, projectId, 'candidate_manifest') ||
      !list(verification.verificationRefs).length || !verification.verificationRefs.every(ref => hasPin(ref, projectId, 'verification'))) return null;
  return verification;
}

export function pendingDeliveryApproval(data, work, now = Date.now()) {
  const task = currentFormalTask(data, work);
  if (task?.phase !== phase) return null;
  const { projectId, storeId } = data.scope();
  const { snapshotRef, approval, operation, review } = task.activeDelivery ?? {};
  const verification = frozenDeliveryCandidate(task.activeDelivery, projectId);
  if (!verification || approval.state !== 'pending' || operation != null) return null;

  // Older trusted hosts have already checked the pending chain server-side. The
  // optional review context adds the body digest (different from the record digest).
  if (review != null && (!digest(review.snapshotDigest) || !['test', 'production'].includes(review.evidenceMode) ||
      !hasPin(review.taskRef, projectId, 'task') || review.taskRef.object_id !== task.id ||
      !Array.isArray(review.basisRefs) || !review.basisRefs.every(ref => hasPin(ref, projectId)) ||
      (review.expiresAt !== null && !(Date.parse(review.expiresAt) > now)))) return null;
  return {
    key: JSON.stringify([projectId, storeId, work.id, task.id, phase,
      approval.objectRef.object_id, snapshotRef.object_id, snapshotRef.revision_id, snapshotRef.digest]),
    task, work, snapshotRef, approvalRef: approval.objectRef, verification, review,
    origin: verifiedFormalSession(data, task),
  };
}

const refLabel = ref => `${ref.object_type} ${ref.object_id}@${ref.revision_id}`;
const taskTitle = gate => gate.work.title || gate.task.title || gate.work.id;

export function approvalHandoff(gate) {
  const { task, snapshotRef, approvalRef, verification, review } = gate;
  return [
    `工作 ${taskTitle(gate)}`,
    `审批 ID ${approvalRef.object_id}`,
    `正式任务 ${task.id}`,
    `固定快照 ${refLabel(snapshotRef)}`,
    review ? `交付快照内容 SHA-256 ${review.snapshotDigest}` : null,
    `候选 ${refLabel(verification.candidateRef)}`,
    `尝试 ${refLabel(verification.attemptRef)}`,
    gate.origin ? `原生对话 ${gate.origin.id}` : null,
  ].filter(Boolean).join('\n');
}

export function renderPhaseApprovalNotice(ui, work, { pendingOnly = false } = {}) {
  if (!work || ui.ctx.phaseApprovalLive?.() === false) return '';
  const gate = pendingDeliveryApproval(ui.data, work);
  if (gate) return `<div class="desk-phase-approval" role="status">
    <strong>交付等待人工审批</strong>${actionButton('查看阶段审批', 'ide:phase-approval', {kind:'tertiary'})}</div>`;
  const task = currentFormalTask(ui.data, work);
  if (task?.phase === phase) {
    return '<p class="desk-phase-approval" role="status">任务处于交付审批阶段，当前没有读到可核对的待审快照。</p>';
  }
  return !pendingOnly && ui.ctx.host?.openSession && verifiedFormalSession(ui.data, task)
    ? `<div class="desk-panel-actions">${actionButton('查看正式任务原对话', 'ide:phase-approval-origin', {kind:'tertiary'})}</div>` : '';
}

export function renderApprovalDialog(gate, { canOpenOrigin, testBridge } = {}) {
  const { snapshotRef, verification, review } = gate;
  const line = (label, value) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`;
  const instructions = testBridge
    ? '此隔离测试会话已接入 DSH 交付审批。请打开原对话，核对此审批 ID 的原卡。若还没有原卡，可在原对话手动请求使用 approve 工具审阅这个审批 ID。'
    : '请把审批 ID 和固定快照交给有权限的交付审阅人。审阅人可在与此 Store 绑定的受信交互终端中，用 human_cli 的 show 核对完整快照，再用 decide 登记实际决定及理由。';
  return `<div class="ide-dialog ide-phase-approval" data-ide-phase-approval="${escape(gate.key)}">
    <p><strong>${escape(taskTitle(gate))}</strong>的交付门禁等待人工决定。请核对固定快照和经检验的候选。</p>
    <dl class="ide-kv">
      ${line('审批 ID', gate.approvalRef.object_id)}
      ${line('交付快照', refLabel(snapshotRef))}
      ${review ? line('快照内容 SHA-256', review.snapshotDigest) : ''}
      ${line('待交付候选', refLabel(verification.candidateRef))}
      ${line('候选所属尝试', refLabel(verification.attemptRef))}
      ${review?.expiresAt ? line('截至', review.expiresAt) : ''}
    </dl>
    <details><summary>固定依据与独立验证</summary><ul>
      ${review ? [review.taskRef, ...review.basisRefs].map(ref => `<li>${escape(refLabel(ref))}</li>`).join('') : ''}
      ${verification.verificationRefs.map(ref => `<li>${escape(refLabel(ref))}</li>`).join('')}
    </ul>${review?.basisTruncated ? '<p>工作台显示部分固定依据。受信审阅入口可查完整快照。</p>' : ''}</details>
    <p>${escape(instructions)}</p>
    ${testBridge ? '' : `<p class="ide-caption"><code>${escape('python -B -m project_kernel.interfaces.headless.human_cli --config HUMAN.json show ' + gate.approvalRef.object_id)}</code></p>`}
    <div class="modal-actions">
      ${canOpenOrigin ? actionButton('打开正式任务原对话', 'ide:phase-approval-origin', {kind:'secondary'}) : ''}
      <button type="button" class="btn primary" data-dialog-apply>复制审阅交接</button>
    </div>
  </div>`;
}

export function createPhaseApprovalDialogs({ show, close, blocked }) {
  const prompted = new Set();
  let displayed = null;

  function open(gate, scene, manual = false) {
    if (!gate || !scene || (!manual && (prompted.has(gate.key) || blocked()))) return;
    const panel = show(gate);
    if (!panel) return;
    prompted.add(gate.key);
    displayed = { panel, key: gate.key, scene };
  }

  function sync(gate, scene, { prompt = true } = {}) {
    if (displayed && (!displayed.panel.isConnected || displayed.key !== gate?.key || displayed.scene !== scene)) {
      if (displayed.panel.isConnected) close(displayed.panel);
      displayed = null;
    }
    if (prompt) open(gate, scene);
  }

  return { sync, open, close: () => sync(null, null) };
}
