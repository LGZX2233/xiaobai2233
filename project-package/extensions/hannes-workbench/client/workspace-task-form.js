const DEFAULT_STOP_RULE = '遇到缺失回执或外部效果不明时保持 unknown；先观察原操作，不自动重放。';

export function createBranchForm({task, plan, requirements, id}) {
  if (!task || !plan || !id) throw new TypeError('task, plan and branch id are required');
  const mapped = (requirements ?? [])
    .filter(item => task.requirementIds.includes(item.id))
    .map(item => ({id: item.id, revision: item.revision, check: item.check, required: item.required}));
  return {
    id,
    title: `${task.title} · ${plan.title}`,
    planId: plan.id,
    planRevision: plan.revision,
    scope: plan.scope,
    budget: plan.budget,
    outputs: (task.evidence ?? []).join(', '),
    stopRule: DEFAULT_STOP_RULE,
    requirementIds: mapped.map(item => item.id),
    requirements: mapped,
    revision: 1,
    frozenRevision: null,
    taskRevision: task.revision,
    taskId: task.id,
  };
}

export function copyBranchForm(form, id) {
  if (!form || !id) throw new TypeError('form and branch id are required');
  return {
    ...structuredClone(form),
    id,
    title: `${form.title} · ${id}`,
    revision: 1,
    frozenRevision: null,
  };
}

export function updateBranchForm(form, field, value) {
  const allowed = new Set(['title', 'planId', 'planRevision', 'scope', 'budget', 'outputs', 'stopRule', 'requirementIds', 'requirements']);
  if (!form || !allowed.has(field)) throw new TypeError('unsupported branch form field');
  return {...form, [field]: value, revision: form.revision + 1};
}

export function freezeBranchForm(form) {
  if (!form) throw new TypeError('form is required');
  if (form.requirements.some(item => item.required && !form.requirementIds.includes(item.id))) throw new TypeError('required acceptance mapping missing');
  return {...form, frozenRevision: form.revision};
}

export function branchFormIsStale(form) {
  return form?.frozenRevision != null && form.frozenRevision !== form.revision;
}

export function branchFormSources(form, task, plan, requirements) {
  return {
    task: `${task.id}@${task.revision}`,
    plan: plan ? `${plan.id}@${plan.revision}` : 'unknown',
    requirements: (requirements ?? []).map(item => `${item.id}@${item.revision}`),
    module: task.module ?? 'unknown',
    modulePackageVersion: 'unknown',
    digest: 'unknown',
  };
}
