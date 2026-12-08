import { escape, exactRef, list, sameRef } from './format.js';
import { cleanBusinessTitle } from './vm.js';

export const branchDecisionActions = { adopt: 'adopt-work-branch', retry: 'retry-work-branch' };
const titles = { adopt: '采用方案', retry: '打回重试' };
const sequence = /^[0-9]{1,19}$/;

export function canReadBranchDecisions(ui, work, sessionId) {
  if (!sessionId || !ui.ctx.inlineBranchDecision) return false;
  const scope = ui.data.projection()?.branchDecisionScope;
  const bound = list(work?.boundSessions).some(binding => binding.sessionId === sessionId);
  return Boolean(bound && !ui.data.readState().stale &&
    Object.values(branchDecisionActions).some(action => ui.capability(action)) &&
    (scope?.operator === true || scope?.workId === work.id && ui.ctx.currentConversationId === sessionId));
}

export function canEnableBranchAdoption(ui) {
  if (!ui.ctx.enableBranchAdoption || ui.data.readState().stale || ui.ctx.isWriteScopeCurrent?.() === false) return false;
  const scope = ui.data.projection()?.branchDecisionScope;
  return scope?.operator === true && scope.canEnableAdoption === true;
}

export function scopedBranchDecision(page, work, branch, attempt) {
  if (!Array.isArray(page?.items) || (page.status !== 'available' && page.schema !== 'project-directory/1')) return null;
  if (!sameRef(page.workRef, work.ref) || !sameRef(page.workBindingRef, work.formalBinding?.ref)) return null;
  return page.items.find(row => row.id === branch.id && sameRef(row.ref, branch.ref) &&
    sameRef(row.attemptRef, attempt.ref)) ?? null;
}

export function decisionChoices(row, kind) {
  if (kind === 'adopt') return row?.adoption ? [{
    id: row.adoption.input.candidateRef.object_id,
    label: row.adoption.label,
    input: row.adoption.input,
  }] : [];
  return list(row?.retry?.choices).map(choice => ({ id: choice.branchId, ...choice }));
}

const sameInput = (left, right) => {
  const fields = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...fields].every(field => left[field] === right[field] || sameRef(left[field], right[field]));
};

function receiptMatches(actual, pin) {
  return ['project_id', 'object_type', 'object_id', 'revision_id'].every(field => actual?.[field] === pin[field]) &&
    (actual.digest == null || actual.digest === pin.digest);
}

export async function verifyBranchDecision(data, kind, scope, receipt, input) {
  if (receipt?.status !== 'committed' || receipt.command !== 'workbench.' + branchDecisionActions[kind] ||
      !sequence.test(String(receipt.commit_seq))) return null;
  const record = receipt.branchDecision;
  const adopted = kind === 'adopt';
  if (!exactRef(record?.ref, scope.workBindingRef?.project_id, adopted ? 'selection' : 'execution_flow_retry') ||
      !/^[a-f0-9]{64}$/.test(record.ref.digest) || !sameRef(record.workBindingRef, scope.workBindingRef) ||
      record.workId !== scope.workId || record.conversationId !== scope.conversationId || record.attemptId !== scope.attemptId ||
      (adopted ? record.branchId !== scope.branchId || input && !sameRef(record.candidateRef, input.candidateRef)
        : record.previousBranchId !== scope.branchId || input && record.branchId !== input.branchRef.object_id) ||
      !list(receipt.object_refs).some(actual => receiptMatches(actual, record.ref))) return null;
  const page = await data.rereadBranchDecisions(scope.workId, scope.conversationId, receipt.commit_seq).catch(() => null);
  const current = sameRef(page?.workBindingRef, scope.workBindingRef) ? list(page.items) : [];
  if (adopted) {
    const selection = current.find(row => row.selected)?.selected;
    if (sameRef(selection, record.ref)) return { message:'已采用此候选。' };
    if (selection) return { message:'该候选当时已采用，当前选择已更新。' };
    return { message:'原采用记录已核对，当前选择待核对。' };
  }
  return { message:'已登记打回重试。派发需另行确认。' };
}

export function openBranchDecisionDialog(ctx, data, { kind, work, lane, attempt, tracks, session, current, row }, submit) {
  const choices = decisionChoices(row, kind);
  if (!choices.length) return;
  const laneTitle = cleanBusinessTitle(lane.title, '执行分支');
  const labels = choices.map(choice => cleanBusinessTitle(tracks.find(item => item.id === choice.id)?.title ||
    choice.label, kind === 'adopt' ? '通过验证的候选' : '已冻结的重试分支'));
  const optionText = (choice, i) => labels.filter(label => label === labels[i]).length > 1
    ? labels[i] + ' · ' + choice.id : labels[i];
  const targetLabel = kind === 'adopt' ? '要采用的候选成果' : '要用于重试的分支';
  const description = kind === 'adopt' ? '将候选登记为当前的人工选择。已冻结的交付与审批继续依据各自的原记录。' :
    '将所选分支登记为同一策略的重试。前次尝试会保留，派发需另行确认。';
  const replacesSelection = kind === 'adopt' && row.adoption.input.expectedSelectionRef != null;
  let busy = false;
  ctx.dialog?.(titles[kind], `<div class="ide-dialog">
    <p><strong>${escape(work.title || '当前工作')} · ${escape(laneTitle)}</strong></p>
    <p>${escape(session.displayTitle || '当前对话')} · ${attempt.isRetry ? '重试记录' : '本次执行'}</p>
    <p>${description}</p>
    ${replacesSelection ? '<p>确认后，此候选将成为当前选择，原选择可在历史记录中查看。</p>' : ''}
    <label class="ide-field"><span>${targetLabel}</span><select name="decisionTarget" required>
      <option value="">请选择</option>${choices.map((choice, i) =>
        `<option value="${escape(choice.id)}">${escape(optionText(choice, i))}</option>`).join('')}</select></label>
    <label class="ide-field"><span>${kind === 'adopt' ? '采用理由' : '打回理由'}</span>
      <textarea name="reason" rows="3" maxlength="2000" required></textarea></label>
    <p data-ide-error role="alert" class="ide-field-error"></p>
    <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>
      ${kind === 'adopt' ? '确认采用' : '登记打回重试'}</button></div></div>`, async panel => {
    if (busy) return;
    const selected = choices.find(choice => choice.id === panel.querySelector('[name="decisionTarget"]').value);
    const reason = panel.querySelector('[name="reason"]').value.trim();
    const error = panel.querySelector('[data-ide-error]');
    const apply = panel.querySelector('[data-dialog-apply]');
    if (!selected || !reason) {
      error.textContent = !selected ? '请选择要处置的候选或重试分支。' : '请填写处置理由。';
      return;
    }
    const stillOpen = () => current() && panel.isConnected !== false;
    if (!stillOpen()) return;
    busy = apply.disabled = true;
    let reusable = true;
    try {
      error.textContent = '';
      const page = await data.rereadBranchDecisions(work.id, session.sessionId);
      if (!stillOpen()) return;
      const latest = decisionChoices(scopedBranchDecision(page, work, lane, attempt), kind);
      if (!latest.some(choice => choice.id === selected.id && sameInput(choice.input, selected.input))) {
        error.textContent = '方案或尝试的记录已变化。理由已保留，请核对最新执行泳道后继续。';
        reusable = false;
        return;
      }
      const result = await submit({ ...selected.input, reason }, panel);
      if (result?.error) {
        error.textContent = result.error;
        reusable = !['OPERATION_OUTCOME_UNKNOWN', 'REQUIRED_FACT_UNKNOWN'].includes(result.code);
      }
    } catch {
      if (stillOpen()) error.textContent = '当前记录暂不可核对。可以保留理由并重新读取。';
    } finally {
      busy = false;
      if (stillOpen()) apply.disabled = !reusable;
    }
  });
}
