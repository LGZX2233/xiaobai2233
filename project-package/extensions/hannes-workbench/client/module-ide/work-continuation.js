import { escape, exactRef, list, moduleDirectoryLabels, modulePath, sameRef } from './format.js';
import { businessVersion } from './vm.js';

const action = 'continue-work';
const ide = value => 'module-ide:ide:' + value;
const enc = encodeURIComponent;
const pinned = (ref, scope, type) => exactRef(ref, scope?.projectId, type) && /^[a-f0-9]{64}$/.test(ref.digest);
const sameBasis = (a, b) => a === null && b === null || sameRef(a, b);
const matches = (ref, pin) => ref && pin && ['project_id','object_type','object_id','revision_id'].every(key => ref[key] === pin[key]) &&
  (!ref.digest || ref.digest === pin.digest);

function moduleName(module, byId) {
  const path = modulePath(module, byId);
  const title = path.map(row => row.name || row.title || row.id).join(' › ');
  return path[0]?.parentId === null ? title : '上级待核对 › ' + title;
}
function basisButton(ref, label, scope) {
  if (!pinned(ref, scope, ref?.object_type)) return '';
  return `<button type="button" class="desk-text-button" data-action="${ide('read-record:' + enc(JSON.stringify(ref)))}">
    ${escape(label)} · ${escape(businessVersion(ref, '固定版本'))}</button>`;
}
function sourceProblem(ui, work) {
  const read = ui.data.readState(), scope = ui.data.scope();
  if (!scope || read.status !== 'available' || read.stale || read.forbidden || ui.ctx.isWriteScopeCurrent?.() === false) return '请先刷新当前项目及工作版本。';
  if (!ui.capability(action) || !ui.ctx.run) return '当前连接未开放工作接续。';
  if (!pinned(work?.ref, scope, 'project_work') || work.ref.object_id !== work.id || work.disposition !== 'open' ||
      work.archived || work.continuation) return '这项工作已接续或已结束。';
  const basis = ui.data.requirement();
  if (!Object.hasOwn(ui.data.projection() ?? {}, 'requirement') || basis && !pinned(basis.ref, scope, 'business_requirement')) return '当前项目需求版本待核对。';
  return ui.continuityBlock?.(action) || '';
}

export async function readContinuedWork(data, id) {
  const visible = data.workOf(id);
  if (visible) return visible;
  const scope = data.scope();
  if (!scope || !id || data.readState().status !== 'available') return null;
  const page = data.directory?.({kind:'work-context', workId:id, as_of_seq:scope.asOf});
  await page?.pending;
  return data.workOf(id);
}

export function renderWorkContinuation(ui, work) {
  const scope = ui.data.scope();
  const previous = work.continuedFrom, next = work.continuation;
  function link(edge, ref, text) {
    if (!pinned(ref, scope, 'project_work') || !pinned(edge?.relationRef, scope, 'project_work_continuation')) return '';
    const row = ui.data.workOf(ref.object_id);
    const record = edge === next && ui.ctx.recoverOperations && !ui.data.isPreview() ?
      `<button type="button" class="desk-text-button" data-action="${ide('check-continuation-record:' + enc(JSON.stringify(edge.relationRef)))}">接续记录</button>` :
      basisButton(edge.relationRef, '接续记录', scope);
    return `<p><button type="button" class="desk-text-button" data-continuation-link="${escape(ref.object_id)}"
      data-action="${ide('open-work-details:' + enc(ref.object_id))}">${text}${row?.title ? ' · ' + escape(row.title) : ''}</button>
      ${record}</p>`;
  }
  const retry = ui.continuityBlock?.(action) && ui.continuationOwner?.() === work.id;
  const recoverySource = ui.continuityBlock?.(action) && ui.continuationOwner?.();
  const offer = !next && work.disposition === 'open' && !work.archived && ui.capability(action);
  if (!previous && !next && !offer && !retry) return '';
  const problem = sourceProblem(ui, work);
  return `<section class="desk-flow-panel" data-work-continuation><header class="desk-panel-title"><h2>工作接续</h2></header>
    ${link(previous, previous?.workRef, '打开原工作')}${link(next, next?.successorRef, '打开后继工作')}
    ${previous || next ? basisButton(work.basisRef, '本工作的固定需求', scope) : ''}
    ${retry || offer ? `<button type="button" class="btn" data-action="${ide(action + ':' + enc(work.id))}"
      ${problem && !retry ? 'disabled' : ''}>${retry ? '核对原接续操作' : '接续到其他模块'}</button>` : ''}
    ${offer && problem && !retry ? `<p>${escape(problem)}
      ${recoverySource && recoverySource !== work.id ? `<button type="button" class="desk-text-button"
        data-action="${ide('open-work-details:' + enc(recoverySource))}">回到待核对的原工作</button>` : ''}</p>` : ''}</section>`;
}

export async function openWorkContinuation(ui, workId, reconcile, readRecordText, acknowledgeVerified) {
  const { data, ctx } = ui;
  const work = data.workOf(workId), scope = data.scope();
  if (!work || !scope || ui.state.focus?.level !== 'work' || ui.state.focus.id !== workId || !ctx.dialog) return;
  const recovering = Boolean(ui.continuityBlock?.(action) && ui.continuationOwner?.() === workId);
  if (!recovering && sourceProblem(ui, work)) return;
  const workRef = { ...work.ref };
  const currentBasis = data.requirement()?.ref;
  const basis = currentBasis ? { ...currentBasis } : null;
  const index = data.moduleIndex();
  const catalog = new Map(index.byId), verifiedPaths = new Map();
  let fullList = !index.truncated;
  let labels = moduleDirectoryLabels(catalog, fullList, verifiedPaths);
  const candidates = new Map();
  function add(rows) {
    for (const row of rows) {
      if (!catalog.has(row.id)) catalog.set(row.id, row);
      if (row.archived === false && !candidates.has(row.id) && row.id !== work.moduleId && pinned(row.semanticRef ?? row.ref, scope, 'business_module') &&
          pinned(row.presentationRef, scope, 'business_module_presentation') &&
          (row.semanticRef ?? row.ref).object_id === row.id && row.presentationRef.object_id === row.id) candidates.set(row.id, row);
    }
  }
  add(index.rows);
  const option = row => `<option value="${escape(row.id)}">${escape(labels.get(row.id) || row.id)}</option>`;
  const sourceModule = data.moduleOf(work.moduleId);
  const sourceName = sourceModule ? moduleName(sourceModule, index.byId) : work.moduleId || '项目级工作';
  const fixed = work.basisRef ?? data.fixedRequirementRef(work);
  const originalRelation = work.continuation?.relationRef;
  const oldPins = {origin:work.moduleRef, originPresentation:work.modulePresentationRef, fixed, relation:originalRelation,
    ...(work.documentRefs ?? {})};
  const extraPins = [['projectRequirementRef','模块采用的项目需求'], ['projectArchitectureRef','项目架构'],
    ['moduleRequirementRef','模块需求'], ['moduleArchitectureRef','模块架构']]
    .filter(([key]) => pinned(oldPins[key], scope, oldPins[key]?.object_type) && !sameRef(fixed, oldPins[key]));
  const presentPath = sourceModule && !sameRef(work.modulePresentationRef, sourceModule.presentationRef);
  const refLabel = ref => ref ? escape(businessVersion(ref, '已固定的版本')) : '未登记';
  const readButton = (field, ref, text = '查看正文') => ref && readRecordText ?
    ` <button type="button" class="desk-text-button" data-continuation-read="${field}">${text}</button>` : '';
  const dialog = ctx.dialog(recovering ? '核对工作接续' : '接续到其他模块',
    `<div class="ide-dialog" data-continuation-review><dl class="ide-kv">
      <div><dt>原工作</dt><dd>${escape(work.title || work.goal || work.id)}</dd></div>
      <div><dt>${presentPath ? '原模块（当前目录路径）' : '原模块'}</dt><dd>${escape(sourceName)}
        ${readButton('origin', work.moduleRef, '查看固定职责')}${readButton('originPresentation', work.modulePresentationRef, '查看办理时的展示版本')}</dd></div>
      <div><dt>原工作固定需求</dt><dd>${refLabel(fixed)}${readButton('fixed', fixed)}</dd></div></dl>
      ${extraPins.length ? `<details><summary>其他固定依据</summary><dl class="ide-kv">${extraPins.map(([key, name]) =>
        `<div><dt>${name}</dt><dd>${refLabel(oldPins[key])}${readButton(key, oldPins[key])}</dd></div>`).join('')}</dl></details>` : ''}
      <p>后继工作沿用工作目标，在目标模块独立推进。已有对话、成果和执行记录留在原工作。</p>
      ${recovering && originalRelation ? readButton('relation', originalRelation, '查看接续记录正文') : ''}
      ${recovering ? '' : `<label class="ide-field"><span>目标模块</span><select data-continuation-target><option value="">选择其他模块</option>
        ${[...candidates.values()].map(option).join('')}</select></label>
        ${index.truncated ? '<button type="button" class="desk-text-button" data-continuation-more>读取更多模块</button>' :
          !candidates.size ? '<p>当前目录没有其他可接续的模块。</p>' : ''}
        <div data-continuation-basis></div>`}
      <pre data-continuation-record class="ide-record-text" tabindex="0" hidden></pre>
      <p role="status" data-continuation-message></p><div class="modal-actions">
      <button type="button" class="btn" data-continuation-check${recovering ? '' : ' hidden'}>核对原操作</button>
      ${recovering ? '' : '<button type="button" class="btn primary" data-continuation-submit disabled>确认建立后继工作</button>'}
      </div></div>`);
  const host = dialog?.matches?.('[data-continuation-review]') ? dialog : dialog?.querySelector('[data-continuation-review]');
  if (!host) return;
  const find = name => host.querySelector('[data-continuation-' + name + ']');
  const select = find('target'), submit = find('submit'), check = find('check'), more = find('more'), message = find('message');
  const active = () => host.isConnected !== false && data.scope()?.projectId === scope.projectId &&
    data.scope()?.storeId === scope.storeId && ui.state.focus?.level === 'work' && ui.state.focus.id === workId;
  let chosen, lastReceipt, acknowledge = acknowledgeVerified, pending = false, cursor;
  function refreshLabels() {
    labels = moduleDirectoryLabels(catalog, fullList, verifiedPaths);
    for (const entry of select?.options ?? []) if (labels.has(entry.value)) entry.textContent = labels.get(entry.value);
    const selectedPath = host.querySelector('[data-continuation-target-path]');
    if (chosen && selectedPath) selectedPath.textContent = labels.get(chosen.id) || chosen.id;
  }
  let reading;
  host.addEventListener('click', event => {
    const field = event.target.closest?.('[data-continuation-read]')?.dataset.continuationRead;
    const ref = { ...oldPins, target:chosen?.ref, basis }[field];
    if (!ref || !active() || !readRecordText) return;
    reading = ref;
    const panel = find('record');
    panel.hidden = false;
    panel.textContent = '正在读取固定版本…';
    readRecordText(ref, (text, problem) => { if (active() && reading === ref) panel.textContent = problem || text; });
  });
  if (more) more.onclick = async () => {
    if (!active() || pending || more.disabled) return;
    more.disabled = true;
    try {
      const prior = new Set(candidates.keys());
      if (cursor === undefined) {
        const cached = data.chain?.({kind:'modules', limit:50, as_of_seq:scope.asOf}, {cachedOnly:true});
        if (cached) { add(cached.items); cursor = cached.nextCursor; more.hidden = cached.complete; }
      }
      if (!more.hidden) {
        const page = data.directory({kind:'modules', limit:50, as_of_seq:scope.asOf, ...(cursor ? {cursor} : {})});
        await page?.pending;
        if (!active()) return;
        if (page?.status !== 'available') throw new Error();
        add(page.items);
        cursor = page.nextCursor;
        more.hidden = !cursor;
      }
      fullList = Boolean(more.hidden);
      refreshLabels();
      for (const row of candidates.values()) if (!prior.has(row.id)) select.insertAdjacentHTML('beforeend', option(row));
      message.textContent = more.hidden ? '已读取本版模块目录。' : '已追加一页目标模块。';
    } catch { if (active()) message.textContent = '模块目录暂不可读，可再次读取。'; }
    finally { if (active()) more.disabled = false; }
  };
  if (select) select.onchange = async () => {
    const id = select.value;
    const row = candidates.get(id);
    chosen = null;
    reading = null;
    find('record').hidden = true;
    submit.disabled = true;
    find('basis').innerHTML = '';
    if (!row || !active()) return;
    let target = row;
    let path = moduleName(row, index.byId);
    if (!Object.hasOwn(row, 'parentId') || !row.name || !row.responsibility || path.startsWith('上级待核对')) {
      message.textContent = '正在读取目标模块的路径与依据…';
      const page = data.directory?.({kind:'module-context', moduleId:id, as_of_seq:scope.asOf});
      await page?.pending;
      if (!active() || id !== select.value) return;
      target = page?.items?.[0];
      if (page?.status !== 'available' || page.moduleId !== id || target?.id !== id || target.archived !== false ||
          !sameRef(target.ref, row.semanticRef ?? row.ref) || !sameRef(target.presentationRef, row.presentationRef)) {
        message.textContent = '目标模块版本或归属待核对，请重新读取。'; return;
      }
      path = [...(page.nextAncestorId ? ['上级待核对'] : []), ...list(page.parentPath).map(parent => parent.title), target.title].join(' › ');
      const missingAncestor = page.nextAncestorId || (target.parentId && !list(page.parentPath).length) ||
        list(page.parentPath).some(parent => !parent.title) || list(page.coverage?.gaps).some(gap =>
          ['parentId', 'parentPath', 'presentationRef'].includes(gap.field));
      verifiedPaths.set(id, {text:path, leaf:target.title, complete:!missingAncestor});
      refreshLabels();
    }
    chosen = {id, ref:{...(row.semanticRef ?? row.ref)}, presentationRef:{...row.presentationRef}};
    find('basis').innerHTML = `<dl class="ide-kv"><div><dt>后继归属</dt><dd data-continuation-target-path>${escape(labels.get(id) || path)}</dd></div>
      <div><dt>目标模块职责</dt><dd>${escape(target.responsibility || '未登记')} · ${escape(businessVersion(chosen.ref, '固定版本'))}${readButton('target', chosen.ref)}</dd></div>
      <div><dt>后继工作固定需求</dt><dd>${refLabel(basis)}${readButton('basis', basis)}</dd></div></dl>`;
    message.textContent = '';
    submit.disabled = false;
  };
  async function verify(receipt) {
    if (!active()) return;
    const read = data.readState();
    if (read.status !== 'available' || read.stale || read.forbidden) {
      check.hidden = false; message.textContent = '当前工作读取尚未更新，请再核对原操作。'; return;
    }
    if (receipt?.command === 'workbench.continue-work' && receipt.status === 'rejected') {
      await acknowledge?.();
      if (active()) message.textContent = '原操作未建立后继。请重新打开并核对当前工作。';
      return;
    }
    const source = await readContinuedWork(data, workId);
    const edge = source?.continuation;
    const successor = pinned(edge?.successorRef, scope, 'project_work') && await readContinuedWork(data, edge.successorRef.object_id);
    const from = successor?.continuedFrom;
    if (!active()) return;
    const receiptMatches = receipt?.command === 'workbench.continue-work' && receipt.status === 'committed' &&
      list(receipt.object_refs).some(ref => matches(ref, edge?.relationRef)) &&
      list(receipt.object_refs).some(ref => matches(ref, edge?.successorRef));
    if (receiptMatches && (!originalRelation || sameRef(originalRelation, edge.relationRef)) &&
        pinned(edge.relationRef, scope, 'project_work_continuation') && sameRef(edge.relationRef, from?.relationRef) &&
        from.workRef?.object_id === workId && pinned(from.workRef, scope, 'project_work') &&
        (!chosen || successor.moduleId === chosen.id && sameRef(from.workRef, workRef) &&
          sameBasis(successor.basisRef, basis) && sameRef(successor.moduleRef, chosen.ref))) {
      await acknowledge?.();
      if (!active()) return;
      ctx.closeDialog?.(dialog);
      ui.openWork(successor.id, 'details');
    } else {
      if (edge && receipt && !receiptMatches) lastReceipt = null;
      check.hidden = false;
      message.textContent = '接续结果待核对，请读取原操作及两端工作记录。';
    }
  }
  check.onclick = async () => {
    if (!active() || pending) return;
    pending = true;
    try {
      if (!lastReceipt) {
        const original = await reconcile(scope);
        if (original) { lastReceipt = original.receipt; acknowledge = original.acknowledge; }
      }
      if (!active()) return;
      data.invalidate();
      await ctx.refresh?.();
      if (active()) await verify(lastReceipt);
    } catch { if (active()) message.textContent = '原操作暂不可读，可再次核对。'; }
    finally { pending = false; }
  };
  if (submit) submit.onclick = async () => {
    if (!active() || pending || submit.disabled || !chosen || chosen.id !== select.value) return;
    const current = data.workOf(workId), target = data.moduleOf(chosen.id);
    const problem = sourceProblem(ui, current);
    if (problem || !sameRef(workRef, current?.ref) || !sameBasis(basis, data.requirement()?.ref ?? null) ||
        target && (target.archived || !sameRef(target.semanticRef ?? target.ref, chosen.ref) || !sameRef(target.presentationRef, chosen.presentationRef)) ||
        !target && scope.asOf !== data.scope().asOf) {
      message.textContent = problem || '工作或目标依据已变化，请重新打开核对。';
      submit.disabled = true; return;
    }
    pending = true; submit.disabled = true; select.disabled = true;
    try {
      lastReceipt = await ui.commitContinuity(action, {workRef, targetModuleRef:chosen.ref,
        targetPresentationRef:chosen.presentationRef, expectedBasisRef:basis}, {successToast:''});
      await verify(lastReceipt);
    } catch (error) {
      if (active()) { message.textContent = error.message || '接续结果待核对。'; check.hidden = !ui.continuityBlock?.(action); }
    } finally { pending = false; }
  };
}
