// A trial is a local selection held by the execution route. The Store owns proposal qualification.
const PIN_FIELDS = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'];
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim() !== '';
const pin = (ref, project, type) => Boolean(ref && typeof ref === 'object' && Object.keys(ref).length === PIN_FIELDS.length
  && PIN_FIELDS.every(key => text(ref[key])) && /^[0-9a-f]{64}$/.test(ref.digest)
  && (project == null || ref.project_id === project) && (type == null || ref.object_type === type));
const samePin = (a, b) => pin(a) && pin(b) && PIN_FIELDS.every(key => a[key] === b[key]);
const sameLock = (a, b) => (a === null && b === null) || samePin(a, b);

export function packageTrial(scope, candidateRef, selection) {
  const { projectId, lock } = scope;
  if (!text(projectId) || !pin(candidateRef, projectId, 'project_combination_candidate')) return null;
  const candidate = list(scope.candidates).find(item => samePin(item.ref, candidateRef));
  if (!candidate) return null;
  const modules = list(scope.modules);
  const packages = list(scope.combination?.packages).filter(item => pin(item?.ref, projectId, 'project_module_package')
    && pin(item.moduleRef, projectId, 'business_module'));
  const rows = Object.entries(candidate.packages ?? {}).map(([moduleId, fixedRef]) => {
    const module = modules.find(item => item.id === moduleId);
    const fixed = packages.find(item => item.moduleRef.object_id === moduleId && samePin(item.ref, fixedRef));
    const liveModule = module?.semanticRef ?? module?.ref;
    const staleModule = module?.archived === true || (liveModule != null && !samePin(liveModule, fixed?.moduleRef));
    const choices = fixed && !staleModule ? packages.filter(item => samePin(item.moduleRef, fixed.moduleRef) && !samePin(item.ref, fixedRef)) : [];
    const replacement = choices.find(item => samePin(item.ref, selection));
    return { moduleId, name: module?.name ?? moduleId, fixedRef, fixed, choices, replacement, staleModule, selected: replacement?.ref ?? fixedRef };
  });
  const changedRows = rows.filter(row => row.replacement);
  const changed = changedRows.length === 1 ? changedRows[0] : null;
  const expiredSelection = Boolean(selection && !changed);
  const currentLock = lock == null ? null : lock.ref;
  const lockVerified = scope.combination?.lock == null ? lock == null : pin(currentLock, projectId, 'project_combination_lock')
    && samePin(currentLock, scope.combination.lock.ref);
  const validState = candidate.state === 'adopted' ? samePin(lock?.candidateRef, candidate.ref)
    : candidate.state === 'candidate' && sameLock(candidate.baseLockRef, currentLock);
  const bindingVerified = pin(scope.binding?.ref, projectId, 'project_work_formal_binding')
    && samePin(candidate.workBindingRef, scope.binding.ref);
  const basisVerified = pin(scope.basisRef, projectId, 'business_requirement')
    && scope.basisRef.object_id === 'overview' && samePin(candidate.requirementsRef, scope.basisRef);
  const versionConflict = !validState || !lockVerified || !bindingVerified || !basisVerified || Boolean(candidate.staleRefs?.length)
    || !rows.length || rows.some(row => !pin(row.fixedRef, projectId, 'project_module_package') || row.staleModule);
  return { candidate, rows, changed, expiredSelection, versionConflict };
}

export function renderPackageTrial(scope, trial, { action, escape, canPropose, reason = '' }) {
  if (!trial) return '<p role="status">当前工作无法核对这份组合提案。请返回工作成果选择可读版本。</p>';
  const { candidate, rows, changed, expiredSelection, versionConflict } = trial;
  const packageLabel = (pkg, ref) => pkg?.version || ref?.revision_id || '版本待核实';
  const sources = new Map();
  const addSource = (label, ref) => {
    if (pin(ref, scope.projectId)) sources.set(JSON.stringify(PIN_FIELDS.map(key => ref[key])), { label, ref });
  };
  addSource('原提案', candidate.ref);
  const choices = rows.map(row => {
    const after = row.replacement ?? row.fixed;
    addSource(row.name + ' · ' + packageLabel(row.fixed, row.fixedRef), row.fixedRef);
    const alternatives = row.choices.map(pkg => {
      const version = packageLabel(pkg, pkg.ref);
      addSource(row.name + ' · ' + version, pkg.ref);
      const peers = [row.fixed, ...row.choices].filter(other => other && packageLabel(other, other.ref) === version);
      let size = 6;
      while (size < 64 && peers.some(other => other.ref.digest !== pkg.ref.digest &&
        other.ref.digest.slice(0, size) === pkg.ref.digest.slice(0, size))) size += 2;
      const distinguish = peers.length > 1 ? ' · ' + pkg.ref.digest.slice(0, size) : '';
      return samePin(pkg.ref, row.selected) ? `<span>${escape(version + distinguish)} · 已选</span>`
        : action('试换 ' + version + distinguish, 'trial-select', pkg.ref, 'text-button', '试换 ' + row.name + ' ' + version + ' · ' + pkg.ref.object_id);
    }).join('');
    return `<tr${row.replacement ? ' data-package-changed' : ''}><th scope="row">${escape(row.name)}</th>
      <td>${escape(packageLabel(row.fixed, row.fixedRef))}</td>
      <td>${escape(packageLabel(after, row.selected))}<small>${row.replacement ? '已试换' : '沿用'}</small></td>
      <td>${alternatives || '已读范围内没有其他同模块版本'}</td></tr>`;
  }).join('');
  const staleNotice = (expiredSelection ? '<p role="status">先前试选的版本已不在当前读取范围，请重新选择。</p>' : '') +
    (versionConflict ? '<p role="status">当前无法核对原提案的工作绑定、项目需求、组合锁或模块版本。提交前请回到现行提案核对。</p>' : '');
  const original = action('查看原提案', 'review', candidate.ref, 'text-button');
  const pins = `<details class="execution-trial-sources" data-execution-disclosure="trial-pins:${escape(candidate.ref.digest)}">
    <summary>核对输入版本与摘要</summary><dl>${[...sources.values()].map(({ label, ref }) =>
      `<dt>${escape(label)}</dt><dd><code>${escape(ref.object_id)}@${escape(ref.revision_id)}</code><br>
      SHA-256 <code>${escape(ref.digest)}</code></dd>`).join('')}</dl></details>`;
  const effects = changed ? `<section class="execution-trial-impact"><h2 tabindex="-1">复验范围</h2><p>
    ${escape(changed.name)} 从 ${escape(packageLabel(changed.fixed, changed.fixedRef))} 换为 ${escape(packageLabel(changed.replacement, changed.selected))}。
    新组合须用整组试选输入取得独立联验，再进入人的采用决定。</p>
    ${action('撤销试换', 'trial-reset', candidate.ref, 'text-button')}
    ${canPropose && !versionConflict ? '<form data-studio-form="trial-reason" class="studio-form"><label>提案理由<textarea name="reason" maxlength="640" rows="2">' +
      escape(reason) + '</textarea></label><button type="submit" class="btn primary">核对新提案</button></form>' : ''}
    </section>` : '';
  return `<div class="execution-trial">${original}
    ${staleNotice}<div class="execution-trial-scroll" role="region" aria-label="模块包版本比较" tabindex="0"><table>
    <caption tabindex="-1">组合输入</caption><thead><tr><th scope="col">模块</th><th scope="col">原提案</th><th scope="col">试选</th><th scope="col">同模块其他版本</th></tr></thead>
    <tbody>${choices}</tbody></table></div>${effects}${pins}
    ${expiredSelection ? action('清除先前试选', 'trial-reset', candidate.ref, 'text-button') : ''}
    ${scope.combination?.coverage?.truncated ? '<p class="studio-caption">当前仅显示已读取的包和候选。</p>' : ''}</div>`;
}
