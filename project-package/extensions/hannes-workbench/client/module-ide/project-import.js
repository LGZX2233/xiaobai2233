import { encode, escape as e, list } from './format.js';
import { businessVersion } from './vm.js';

const ide = action => `module-ide:ide:${action}`;
const statuses = {
  readable: '可读', changed: '来源已改', missing: '文件缺失', unreadable: '原件暂不可读',
  unsupported: '当前只能查看文件信息', invalid: '文件引用无效',
};
const bases = { inferred: '待核对', declared: '文件明示', confirmed: '已确认' };
const changes = { reuse: '沿用', create: '新建', update: '更新', conflict: '冲突' };
const structureActions = { retain: '保留', create: '新建', update: '调整', archive: '结束当前职责' };
const analysisCorrections = {
  analysis_quote_ambiguous: '这段原文重复出现，请让助手引用能唯一定位的段落。',
  analysis_quote_not_found: '引用的原句没在文件中找到，请让助手重新核对原件。',
  analysis_source_changed: '引用的原件已变化，请重新读取工程材料。',
  analysis_baseline_changed: '工程结构已变化，请重新读取工程后再请助手整理。',
  analysis_explanation_without_evidence: '说明缺少可核对的原文，请让助手补上出处。',
  analysis_structure_requires_user_input: '需要你明确说明想调整哪些职责，再让助手整理。',
  analysis_structure_quote_not_in_user_input: '候选未能引用你提出的结构调整原话，请让助手重新核对。',
};
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const defaultManifest = 'xiaobai.project.json';
const base64 = value => typeof value === 'string' && /^[a-z0-9+/]+={0,2}$/i.test(value);
const savedStructure = value => Boolean(value?.structure?.id && value.project?.id);
const idOf = item => item?.candidateId ?? item?.id;
const rows = value => list(value?.modules);
const refKey = ref => JSON.stringify([ref?.path, ref?.locator ?? '']);
const nameOf = item => item?.name || item?.id || '未命名模块';

function outButton(text, action, attrs = '') {
  return `<button type="button" class="desk-text-button" data-action="${ide(action)}" ${attrs}>${e(text)}</button>`;
}

function button(text, action, value = '', attrs = '') {
  return `<button type="button" class="desk-text-button" data-import-action="${action}" data-import-value="${e(value)}" ${attrs}>${e(text)}</button>`;
}

function generatedDocumentPath(path) {
  return /^docs\/xiaobai\/(project|modules)\/[a-f0-9]{24}-([a-f0-9]{20})\.md$/.exec(path);
}

function generatedDocumentTitle(ref, kind) {
  // The Kernel writes generated Markdown at a reserved path keyed by its content digest.
  const match = generatedDocumentPath(ref?.path);
  if (match?.[1] === kind && ref.textSha256?.startsWith(match[2])) {
    return kind === 'project' ? '项目说明' : '模块说明';
  }
  return '';
}

function entryLabels(refs, project, modules = []) {
  const named = new Map();
  const labels = moduleLabels(modules);
  for (const [item, kind] of [[project, 'project'], ...modules.map(item => [item, 'modules'])]) {
    const title = generatedDocumentTitle(item?.doc, kind);
    if (title) {
      const owner = labels.get(idOf(item));
      named.set(item.doc.path, { title, location: [owner?.name, owner?.qualifier].filter(Boolean).join(' · ') });
    }
  }
  const base = ref => named.get(ref.path)?.title || generatedDocumentTitle(ref, 'modules') || generatedDocumentTitle(ref, 'project') || ref.path.split('/').at(-1);
  const pathsByName = new Map();
  for (const ref of refs) {
    const name = base(ref);
    if (!pathsByName.has(name)) pathsByName.set(name, new Set());
    pathsByName.get(name).add(ref.path);
  }
  return ref => {
    const name = base(ref);
    if ((pathsByName.get(name)?.size ?? 0) < 2) return ref.locator ? `${name} · ${ref.locator}` : name;
    const parent = ref.path.slice(0, ref.path.lastIndexOf('/') + 1);
    const location = [named.get(ref.path)?.location || parent || '项目根目录', ref.locator].filter(Boolean).join(' · ');
    return `${name} · ${location}`;
  };
}

function documents(value) {
  const refs = new Map();
  const add = doc => {
    if (doc?.path) refs.set(refKey(doc), { ...refs.get(refKey(doc)), ...doc });
  };
  for (const item of [value?.project, ...rows(value)]) {
    add(item?.doc);
    list(item?.sources).forEach(record => add(record.doc));
    list(item?.dependsOn).forEach(edge => add(edge.source));
  }
  list(value?.documents).forEach(add);
  list(value?.analysis?.evidence).forEach(entry => add(entry.doc));
  return [...refs.values()];
}

function itemDocuments(item) {
  const refs = new Map();
  for (const doc of [item?.doc, ...list(item?.sources).map(row => row.doc)]) {
    if (doc?.path) refs.set(refKey(doc), doc);
  }
  return [...refs.values()];
}

function exactDocument(item, read) {
  return itemDocuments(item).find(ref => refKey(ref) === refKey(read) &&
    (ref.textSha256 ? ref.textSha256 === read?.textSha256 : ref.byteSha256 && ref.byteSha256 === read?.byteSha256));
}

function generatedExplanation(ref) {
  return generatedDocumentTitle(ref, 'modules') || generatedDocumentTitle(ref, 'project');
}

function recentDocument(state, opened, item) {
  const recent = state.recent;
  if (!recent || recent.projectId !== opened.project?.id || recent.manifestPath !== opened.manifestPath || recent.moduleId !== item?.id) return;
  return exactDocument(item, recent.document);
}

function modulePath(item, items) {
  const path = [nameOf(item)];
  const seen = new Set([idOf(item)]);
  for (let parent = item?.parentCandidateId ?? item?.parentId; parent && !seen.has(parent);) {
    const up = items.find(row => row.id === parent || idOf(row) === parent);
    if (!up) break;
    seen.add(parent);
    path.unshift(nameOf(up));
    parent = up.parentCandidateId ?? up.parentId;
  }
  return path.join(' › ');
}

function moduleLabels(items) {
  const paths = items.map(item => modulePath(item, items));
  return new Map(items.map((item, index) => {
    const same = items.filter((_, i) => paths[i] === paths[index]);
    const source = item.doc?.path;
    const qualifier = same.length < 2 ? '' : source && same.filter(row => row.doc?.path === source).length === 1 ? source : idOf(item);
    return [idOf(item), { name: paths[index], qualifier }];
  }));
}

function exactBinding(opened, portalId) {
  const binding = opened?.binding;
  return binding?.status === 'bound' && Object.hasOwn(binding.moduleMap ?? {}, portalId)
    ? binding.moduleMap[portalId] : null;
}

function renderIssues(issues) {
  if (!list(issues).length) return '';
  return `<div class="desk-import-issues"><h3>需要核对</h3><ul>${issues.map(issue => {
    const path = issue?.path || issue?.objectId;
    const detail = issue?.message || issue?.reason || issue?.code || '请重新核对这个条目。';
    return `<li>${path ? `<code>${e(path)}</code> ` : ''}${e(detail)}</li>`;
  }).join('')}</ul></div>`;
}

function bindingStatus(value) {
  if (!savedStructure(value)) return '';
  const labels = {
    unbound: '这份工程资料还未关联本机工作模块。', stale: '本机关联需要根据当前结构重核。',
    conflict: '本机关联有冲突。', error: '本机关联暂未成功。',
  };
  return labels[value.binding?.status] || '';
}

export function renderImportedDocument(document, ref, feedback = '') {
  if (!ref) return '<p>选择一份材料查看原件。</p>';
  const image = document?.format === 'image' && imageTypes.has(document.mediaType) && base64(document.dataBase64);
  return `<div class="desk-import-original"><header><h3 tabindex="-1" data-import-read-title>正在阅读的原件</h3><code>${e(ref.path)}</code>${ref.locator ? `<p>${e(ref.locator)}</p>` : ''}</header>
    ${feedback ? `<p role="status">${e(feedback)}</p>` : ''}
    ${document?.status ? `<p role="status">${e(statuses[document.status] || document.status)}</p>` : ''}
    ${typeof document?.text === 'string' ? `<pre tabindex="0">${e(document.text)}</pre>` : ''}
    ${image ? `<img src="data:${document.mediaType};base64,${document.dataBase64}" alt="${e(ref.path)}">` : ''}
    ${document?.format === 'pdf' && base64(document.dataBase64)
      ? `<a download="${e(ref.path.split('/').at(-1))}" href="data:application/pdf;base64,${document.dataBase64}">下载原 PDF</a>` : ''}</div>`;
}

function docChoice(doc, label, index, active, owner) {
  const status = statuses[doc.status] ?? (owner ? '归属待定' : '');
  return `<li>${button(label, 'read', index, `aria-pressed="${active}" data-import-doc`)}${status ? `<small>${e(status)}</small>` : ''}</li>`;
}

function editFields(model, item, refs, refName) {
  const module = item !== model.selection.project;
  const key = idOf(item);
  const used = new Set(list(item.sources).map(source => refKey(source.doc)));
  const canBeParent = row => row !== item && !row.archived;
  return `<div class="desk-import-edit">
    <label>${module ? '模块名称' : '工程名称'}<input data-import-field="name" required maxlength="200" value="${e(item.name ?? '')}"></label>
    ${module ? `<label>所属上级模块<select data-import-field="parentCandidateId"><option value="">工程直属</option>
      ${model.selection.modules.filter(canBeParent).map(row => `<option value="${e(idOf(row))}"${item.parentCandidateId === idOf(row) ? ' selected' : ''}>${e(modulePath(row, model.selection.modules))}</option>`).join('')}</select></label>` : ''}
    <label>${module ? '选作模块说明的文件' : '选作项目说明的文件'}<select data-import-field="doc"><option value="">${item.doc ? '沿用当前说明' : '保存时生成说明'}</option>
      ${refs.map((ref, index) => `<option value="${index}"${refKey(item.doc) === refKey(ref) || !refs.some(existing => refKey(item.doc) === refKey(existing)) &&
        refs.findIndex(existing => existing.path === item.doc?.path) === index ? ' selected' : ''}>${e(refName(ref))}</option>`).join('')}</select></label>
    ${item.doc ? `<label>原文定位说明<input data-import-field="locator" maxlength="200" value="${e(item.doc.locator || '')}" placeholder="例如第 6 页或收货复核章节"></label>` : ''}
    <label>${module ? '补记已确认职责' : '补记已确认的项目范围'}<textarea data-import-field="description" rows="3">${e(item.description || '')}</textarea></label>
    ${refs.length ? `<details class="desk-import-assign"${model.assignOpen ? ' open' : ''}><summary>设置资料归属</summary><fieldset><legend>这处可引用的材料</legend>${refs.map((ref, index) =>
      `<label><input type="checkbox" data-import-source="${index}"${used.has(refKey(ref)) ? ' checked' : ''}> <span>${e(refName(ref))}</span></label>`).join('')}</fieldset></details>` : ''}
    ${module && item.id ? `<label class="desk-import-checkbox"><input type="checkbox" data-import-field="archived"${item.archived ? ' checked' : ''}> 结束此模块的当前职责，保留原资料和既有工作</label>` : ''}
    ${module && !item.id && model.created.has(key) ? button('移除尚未保存的新模块', 'remove', key) : ''}</div>`;
}

function filePlan(value) {
  const paths = list(value?.fileChanges);
  if (!paths.length) return '';
  return `<details class="desk-import-files" open><summary>将处理的文件 · ${paths.length}</summary><ul>${paths.map(row =>
    `<li><strong>${e(changes[row.action] || row.action)}</strong><code>${e(row.path)}</code></li>`).join('')}</ul></details>`;
}

function selectionFor(value) {
  const editable = item => ({ name: item.name, ...(item.doc ? { doc: item.doc } : {}),
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
    sources: list(item.sources).map(source => ({ ...source })) });
  return { project: editable(value.project), modules: rows(value).map(item => ({
    ...editable(item), candidateId: idOf(item), ...(item.id ? { id: item.id } : {}),
    ...(item.parentCandidateId || item.parentId ? { parentCandidateId: item.parentCandidateId || item.parentId } : {}),
    ...(item.archived ? { archived: true } : {}),
  })) };
}

function refInput(doc) {
  const locator = doc.locator?.trim();
  return { path: doc.path, ...(locator ? { locator } : {}) };
}

function documentIndex(refs, doc) {
  const exact = refs.findIndex(ref => refKey(ref) === refKey(doc));
  return exact >= 0 || !doc?.path ? exact : refs.findIndex(ref => ref.path === doc.path);
}

function pendingSelection(model) {
  const transmit = (item, previous) => {
    const { doc, sources, description, ...selected } = item;
    if (doc && refKey(doc) !== refKey(previous?.doc)) selected.doc = refInput(doc);
    if (description !== undefined && description !== previous?.description) selected.description = description;
    if (JSON.stringify(sources) !== JSON.stringify(list(previous?.sources))) {
      selected.sources = list(sources).map(({ doc, basis, record }) => ({ doc: refInput(doc), basis, ...(record ? { record: refInput(record) } : {}) }));
    }
    return selected;
  };
  return {
    project: transmit(model.selection.project, model.preview.project),
    modules: model.selection.modules.map(item => transmit(item, rows(model.preview).find(row => idOf(row) === idOf(item)))),
  };
}

function renderManifestChoice(model) {
  return `<details class="desk-import-manifest"${model.manifestChoiceOpen ? ' open' : ''}><summary>使用其他工程清单</summary>
    <label>项目内相对路径<input data-import-manifest maxlength="512" value="${e(model.manifestPathInput ?? model.manifestPath ?? '')}" placeholder="${defaultManifest}"></label>
    ${button('读取这个清单', 'read-manifest')}${model.pathFeedback ? `<p role="alert">${e(model.pathFeedback)}</p>` : ''}</details>`;
}

function renderDocumentView(model) {
  return renderImportedDocument(model.document, model.refs[model.docIndex], model.readFeedback) + renderIssues(model.documentIssues);
}

function downloadImport(document, bundle) {
  if (bundle?.mediaType !== 'application/zip' || !base64(bundle.dataBase64)) return false;
  const bytes = Uint8Array.from(atob(bundle.dataBase64), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: bundle.mediaType }));
  const link = document.createElement('a');
  link.download = typeof bundle.name === 'string' && /^[^\\/:*?"<>|\u0000-\u001f]+\.zip$/iu.test(bundle.name) ? bundle.name : 'xiaobai-project.zip';
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

function renderWorkImpact(impact, moduleName) {
  if (!impact) return '<p>还没有读到这个模块在本机的工作范围。</p>';
  return `<section class="desk-import-impact"><h3>在办工作</h3><p>以下工作仍留在${e(moduleName)}，沿用原依据和原对话。</p>
    ${impact.works.length ? `<ul>${impact.works.map(work => `<li>${button(work.title || work.goal || '未命名工作', 'work-impact', work.id)}</li>`).join('')}</ul>` : '<p>已读取范围内暂无在办工作。</p>'}
    ${impact.partial ? '<p>本机只返回了部分工作，名单待补齐。</p>' : ''}</section>`;
}

function analysisSelection(preview) {
  const defaults = selectionFor(preview);
  const selection = preview.analysis.selection;
  const byId = new Map(defaults.modules.map(item => [idOf(item), item]));
  for (const item of list(selection.modules)) {
    const id = idOf(item);
    byId.set(id, { ...byId.get(id), ...item, candidateId: id });
  }
  return { project: { ...defaults.project, ...selection.project }, modules: [...byId.values()] };
}

function renderAnalysisGuide(model) {
  const job = model.analysisJob;
  const capability = model.analysisCapability;
  if (model.analysis) return '';
  const enabled = capability?.status === 'available';
  const description = model.analysisError || job?.reason || (job?.resumeError ? '暂时无法回到本项目的原生对话。' :
    enabled ? '在本项目原生对话里说出要适配的目标，或请助手按现有材料整理。' +
      (model.autoReviewDefault && !model.manifestPath && !job ? '整理好的建议会出现在助手回复下方。' : '') :
      capability?.reason || '当前宿主未接入导入分析。你仍可查看原件并直接导入。');
  return `<section class="desk-import-analysis-guide" aria-label="助手整理工程">
    <div><h3>${job?.status === 'ready' ? '助手候选待核对' : '请助手整理工程'}</h3><p role="status">${e(description)}</p></div>
    ${job?.status === 'ready' ? `<button class="btn primary" type="button" data-import-action="review-analysis">核对助手候选</button>` :
      enabled ? `<button class="btn primary" type="button" data-import-action="analysis-start">${job?.analysisId ? '继续项目对话' : '打开项目对话'}</button>` : ''}
  </section>`;
}

function analysisModuleChanges(model, workInfo) {
  const { preview, analysis, selection, opened } = model;
  const labels = moduleLabels(selection.modules);
  const proposals = new Map();
  for (const item of selection.modules) {
    const id = idOf(item);
    proposals.set(preview.candidateMap?.[id] || item.id || id, item);
  }
  const endings = new Map(list(analysis.structureIntent?.endExistingModules).map(entry => [entry.id, entry.quote]));
  return list(preview.structureChanges).map(row => {
    const item = proposals.get(row.id);
    const original = rows(preview).find(entry => entry.id === row.id);
    const candidateId = idOf(item) || idOf(original);
    const requested = list(analysis.selection.modules).find(entry => idOf(entry) === candidateId);
    const moduleId = row.action === 'archive' && exactBinding(opened, row.id);
    return { ...row, candidateId, label: labels.get(candidateId)?.name || row.name,
      previousName: row.action === 'update' && original?.name && item?.name && original.name !== item.name ? original.name : '',
      description: row.action === 'archive' ? original?.description || original?.summary :
        item?.description !== original?.description ? item?.description : '',
      dependencies: list(requested?.dependsOn).map(edge => labels.get(edge.candidateId || idOf(proposals.get(edge.module)))?.name).filter(Boolean),
      addsSources: Boolean(list(requested?.sources).length), endingQuote: endings.get(row.id),
      impact: moduleId ? workInfo?.(moduleId) : null };
  });
}

function groupedAnalysisEvidence(evidence, labels, changedIds) {
  const groups = new Map();
  for (const [sourceIndex, entry] of evidence.entries()) {
    const { doc, quote, firstLine, lastLine, candidateId } = entry;
    const project = entry.kind === 'project';
    const key = JSON.stringify([refKey(doc), doc.textSha256, doc.byteSha256, firstLine, lastLine, quote]);
    if (!groups.has(key)) groups.set(key, { doc, quote, sourceIndex, owners: new Map(), relevant: false });
    const group = groups.get(key);
    group.owners.set(project ? 'project' : candidateId, project ? '项目说明' : labels.get(candidateId)?.name || '模块说明');
    group.relevant ||= project || changedIds.has(candidateId);
  }
  const heading = group => /^#{1,6}\s+[^\r\n]+\s*$/u.test(group.quote);
  return [...groups.values()].sort((left, right) => Number(right.relevant) - Number(left.relevant) ||
    Number(heading(left)) - Number(heading(right)) || right.owners.size - left.owners.size);
}

export function importReviewExcerpt(text, limit = 180, lines = 3) {
  if (typeof text !== 'string' || !text) return { text: '', clipped: false };
  const paragraphs = text.split(/\r?\n/u);
  const first = Array.from(paragraphs.slice(0, lines).join('\n'));
  if (first.length <= limit && paragraphs.length <= lines) return { text, clipped: false };
  return { text: first.slice(0, limit).join('').trimEnd() + '…', clipped: true };
}

function reviewText(text, { limit = 180, lines = 3, quote = false, label = '', expandLabel = '查看全文' } = {}) {
  const excerpt = importReviewExcerpt(text, limit, lines);
  if (!excerpt.text) return '';
  const tag = quote ? 'blockquote' : 'p';
  const prefix = label ? `<strong>${e(label)}</strong> ` : '';
  return `<${tag}>${prefix}${e(excerpt.text)}</${tag}>${excerpt.clipped ? `<details class="desk-import-review-more"><summary>${e(expandLabel)}</summary><${tag}>${e(text)}</${tag}></details>` : ''}`;
}

function renderAnalysisEvidence(group, refs, sourceTitle) {
  const index = documentIndex(refs, group.doc);
  const owners = [...group.owners.values()];
  return `<li>${reviewText(group.quote, { limit: 120, quote: true, expandLabel: '查看完整引文' })}
    ${index >= 0 ? button(sourceTitle(group.doc), 'read', index) : ''}
    ${owners.length > 4 ? `<details><summary>用于 ${owners.length} 项说明</summary><ul>${owners.map(name => `<li>${e(name)}</li>`).join('')}</ul></details>` :
      `<p class="desk-import-evidence-owners">${owners.map(e).join('、')}</p>`}</li>`;
}

function renderAnalysisWork(row) {
  const impact = row.impact;
  if (!impact) return '<p>旧工作仍可从原模块按固定版本查阅。暂未读到在办工作的名单。</p>';
  const links = impact.works.map(work => `<li>${button(work.title || work.goal || '未命名工作', 'work-impact', JSON.stringify([row.id, work.id]))}</li>`).join('');
  return `<p>旧工作仍可从原模块按固定版本查阅。</p>
    ${impact.works.length > 3 ? `<details><summary>查看 ${impact.works.length} 项在办工作</summary><ul>${links}</ul></details>` : links ? `<ul>${links}</ul>` : '<p>已读取范围内暂无在办工作。</p>'}
    ${impact.partial ? '<p>本机只返回了部分工作。</p>' : ''}`;
}

function adoptionImpact(model, moduleChanges, canWrite, canExport, canBind) {
  const { preview, opened } = model;
  const scopeBinding = opened?.binding?.status;
  const writable = canWrite && preview.writable === true;
  const canRegister = writable && canBind && (!savedStructure(opened) || opened.bindable !== false) && scopeBinding !== 'conflict' && scopeBinding !== 'error';
  const registered = moduleChanges.filter(row => exactBinding(opened, row.id)).length;
  const count = action => moduleChanges.filter(row => row.action === action).length;
  const effects = [
    count('create') ? (canRegister ? `建立 ${count('create')} 个正式模块。` : `在工程清单中新增 ${count('create')} 个模块。`) : '',
    count('update') ? `更新 ${count('update')} 个模块。` : '',
    count('archive') ? `结束 ${count('archive')} 个模块的当前职责。` : '',
  ].filter(Boolean);
  const written = list(preview.fileChanges).filter(row => row.action === 'create' || row.action === 'update');
  const generated = kind => written.filter(row => generatedDocumentPath(row.path)?.[1] === kind).length;
  const projectDocs = generated('project');
  const moduleDocs = generated('modules');
  const manifest = written.find(row => row.path === (preview.manifestPath || defaultManifest));
  const fileEffects = [manifest ? (manifest.action === 'create' ? '新建工程清单' : '更新工程清单') : '',
    projectDocs ? `生成 ${projectDocs} 份项目说明` : '', moduleDocs ? `生成 ${moduleDocs} 份模块说明` : ''].filter(Boolean);
  const fileText = fileEffects.length ? fileEffects.join('，') + '。' : written.length ? `处理 ${written.length} 个工程文件。` : '沿用现有工程文件。';
  const registration = !writable ? (canExport ? '当前连接可下载工程材料。写入工程需要有写权限的连接。' :
    '当前连接可核对候选，写入工程需要有写权限的连接。') : canRegister ? (registered ?
    `已有 ${registered} 个模块沿用本机关联。` : '保存时登记到本机。') : canBind ?
    '工程文件可以先保存，本机登记仍待核对。' : '当前连接只保存工程文件，本机模块暂不登记。';
  return {
    effects: effects.join(''), fileText, registration,
    recovery: writable && canBind ? '本机登记如暂未完成，可从已保存的工程清单重开，再核对登记。' : '',
  };
}

export function importReviewProjection(preview, { opened, selection, canWrite, canExport, canBind, workInfo } = {}) {
  const analysis = preview?.analysis;
  if (preview?.status !== 'preview' || !preview.project || analysis?.status !== 'verified' || !analysis.selection) return null;
  selection ??= analysisSelection(preview);
  const itemLabels = moduleLabels(selection.modules);
  const model = { preview, analysis, selection, opened };
  const moduleChanges = analysisModuleChanges(model, workInfo);
  const adoption = adoptionImpact(model, moduleChanges, canWrite, canExport, canBind);
  const changed = moduleChanges.filter(row => row.action !== 'retain');
  const unchanged = moduleChanges.filter(row => row.action === 'retain');
  const changedIds = new Set(changed.map(row => row.candidateId));
  const sourceGroups = groupedAnalysisEvidence(list(analysis.evidence), itemLabels, changedIds);
  const projectChange = analysis.selection.project?.description !== preview.project.description ? analysis.selection.project?.description : '';
  const sourceTitle = entryLabels(sourceGroups.map(group => group.doc), preview.project, selection.modules);
  return { projectName: selection.project.name, purpose: analysis.purpose, rationale: analysis.structureIntent?.explanation,
    intentQuote: analysis.structureIntent?.quote !== analysis.purpose ? analysis.structureIntent?.quote : '',
    projectChange, changed, unchanged, adoption, evidence: sourceGroups.map(group => ({ ...group, title: sourceTitle(group.doc) })),
    conflicts: list(preview.fileChanges).some(row => row.action === 'conflict') };
}

function renderAnalysisReview(model, canWrite, canExport, canBind, workInfo) {
  const { preview, analysis, feedback, busy, refs, selection } = model;
  const projection = importReviewProjection(preview, { selection, opened: model.opened, canWrite, canExport, canBind, workInfo });
  if (!projection) return '';
  const { changed, unchanged, adoption, conflicts, evidence, projectChange } = projection;
  const primaryEvidence = evidence.slice(0, 3);
  const furtherEvidence = evidence.slice(3);
  const sourceTitle = doc => evidence.find(group => group.doc === doc)?.title;
  const selectedWork = model.workDetail && changed.filter(row => row.action === 'archive').flatMap(row =>
    list(row.impact?.works).map(work => ({ row, work }))).find(({ row, work }) => JSON.stringify([row.id, work.id]) === model.workDetail);
  if (selectedWork) {
    const { row, work } = selectedWork;
    return `<section class="desk-import-body desk-import-work-detail"><div class="desk-import-scroll" data-import-scroll>
      <h3>${e(work.title || work.goal || '未命名工作')}</h3><p>原模块 ${e(row.label)} · ${e(businessVersion(work.moduleRef, '固定模块版本暂未读到'))}</p>
      ${work.goal && work.goal !== work.title ? `<p>${e(work.goal)}</p>` : ''}<p>采用候选后，工作仍保留原归属、版本和对话。</p>
      </div><footer class="desk-import-actions">${button('返回候选核对', 'back-impact')}</footer></section>`;
  }
  const issues = list(model.result?.issues || preview.issues);
  return `<section class="desk-import-body desk-import-review"${busy ? ' aria-busy="true"' : ''}>
    <div class="desk-import-scroll" data-import-scroll>
      <header class="desk-import-head"><div><h3>${e(selection.project.name)}</h3>
        ${reviewText(analysis.purpose, { label: '你提出的目标', limit: 150, expandLabel: '查看完整目标' })}</div></header>
      <div class="desk-import-review-layout">
        <section class="desk-import-review-section" aria-label="本次工程调整"><h3>如何组织</h3>
          ${reviewText(projectChange, { expandLabel: '查看完整项目说明' })}
          ${changed.length ? `<ul class="desk-import-review-changes" data-import-changed-modules>${changed.map(row => `<li>
            <strong>${e(row.label)}</strong><span class="desk-import-review-action">${e(structureActions[row.action] || '模块变更')}</span>
            ${row.description ? reviewText(row.description, { expandLabel: '查看完整职责说明' }) : row.addsSources ? '<p>补充原文依据。</p>' : ''}
            ${row.dependencies.length ? `<p>依赖 ${row.dependencies.map(e).join('、')}</p>` : ''}
            ${row.action === 'archive' ? `${reviewText(row.endingQuote, { limit: 120, quote: true, expandLabel: '查看完整原话' })}${renderAnalysisWork(row)}` : ''}</li>`).join('')}</ul>` : '<p>模块分工沿用现有结构。</p>'}
          ${reviewText(analysis.structureIntent?.explanation, { label: '助手的调整理由', expandLabel: '查看完整结构说明' })}
          <h3>采用后的变化</h3>
          ${adoption.effects ? `<p data-import-business-impact>${e(adoption.effects)}</p>` : ''}<p>${e(adoption.fileText)}</p><p>${e(adoption.registration)}</p>
          ${unchanged.length ? `<details data-import-retained-modules><summary>保留 ${unchanged.length} 个模块</summary><ul>${unchanged.map(row => `<li>${e(row.label)}</li>`).join('')}</ul></details>` : ''}
        </section>
        <section class="desk-import-review-section desk-import-review-evidence"><h3>依据的原文</h3>
          ${analysis.structureIntent?.quote !== analysis.purpose ? reviewText(analysis.structureIntent?.quote, { label: '你提出的分工要求', limit: 120, expandLabel: '查看完整原话' }) : ''}
          ${primaryEvidence.length ? `<ul>${primaryEvidence.map(group => renderAnalysisEvidence(group, refs, sourceTitle)).join('')}</ul>` : '<p>候选没有引用可核对的原文。</p>'}
          ${furtherEvidence.length ? `<details><summary>其余 ${furtherEvidence.length} 条原文</summary><ul>${furtherEvidence.map(group => renderAnalysisEvidence(group, refs, sourceTitle)).join('')}</ul></details>` : ''}
          ${model.docIndex >= 0 ? `<div data-import-document-view>${renderDocumentView(model)}</div>` : ''}
        </section>
      </div>
      <section class="desk-import-review-section">
        ${conflicts ? '<p>有文件冲突需要处理，当前无法采用。</p>' : ''}
        <details><summary>查看具体文件与候选来源${issues.length ? `（${issues.length} 项需核对）` : ''}</summary>
          ${filePlan(preview)}
          ${adoption.recovery ? `<p>${e(adoption.recovery)}</p>` : ''}
          ${model.requestRef ? `<p>项目对话来源回合 ${e(model.requestRef.turnId)}</p>` : ''}
          ${renderIssues(issues)}</details>
        ${feedback ? `<p role="status">${e(feedback)}</p>` : ''}
      </section>
    </div>
    <footer class="desk-import-actions" aria-label="核对助手候选">
      ${canWrite && preview.writable === true && model.checked && !conflicts ? '<button type="button" class="btn primary" data-import-action="save">确认采用</button>' : ''}
      ${(!canWrite || preview.writable !== true) && canExport && model.checked && !conflicts ? button('下载工程材料', 'export') : ''}
      ${button('告诉助手怎么改', 'analysis-revise')}
      ${model.canEndAnalysis ? button('结束本次整理', 'analysis-end') : ''}
    </footer></section>`;
}

function renderPanel(model, canWrite, canExport, canBind, canDiscuss, canOpenModule, workInfo) {
  const { result, preview, opened, itemId, feedback, busy } = model;
  const value = preview ?? opened;
  if (!value?.project) return `<div class="desk-import-body" ${busy ? 'aria-busy="true"' : ''}>
    <div class="desk-import-scroll"><p role="status">${e(feedback || '正在读取当前工程…')}</p>${renderIssues(result?.issues)}${renderManifestChoice(model)}</div>
    ${!busy ? `<footer class="desk-import-actions">${button('重新读取', 'retry')}</footer>` : ''}</div>`;
  if (model.analysis) return renderAnalysisReview(model, canWrite, canExport, canBind, workInfo);
  const items = model.selection?.modules ?? rows(value);
  const item = items.find(row => idOf(row) === itemId);
  const scopeItem = item ?? model.selection?.project ?? value.project;
  const savedItem = rows(opened).find(row => idOf(row) === itemId);
  const bound = item && exactBinding(opened, savedItem?.id);
  const refs = model.refs;
  const labels = moduleLabels(items);
  const basesById = new Map(rows(preview).map(row => [idOf(row), bases[row.basis]]));
  const attached = itemDocuments(scopeItem);
  const referenced = new Set([value.project, ...items].flatMap(itemDocuments).map(refKey));
  const docs = item ? attached : refs;
  const original = rows(value).find(row => idOf(row) === itemId) ?? item;
  const docName = entryLabels(docs, value.project, item ? [original] : rows(value));
  const refName = entryLabels(refs, value.project, rows(value));
  const writeHere = Boolean(canWrite && value?.writable === true);
  const editable = Boolean(preview && (writeHere || canExport));
  const defaultModule = !preview?.structure && items.length === 1 && !model.selectionEdited &&
    (preview?.defaultSelection === 'whole-project' || rows(preview).every(row => row.basis === 'inferred'));
  const proposedIssues = model.checked ?? result;
  const blocked = proposedIssues?.status === 'conflict' || list(proposedIssues?.fileChanges).some(row => row.action === 'conflict');
  const relationship = id => labels.get(id)?.name || id || '模块待核对';
  const impact = item?.id && preview && bound ? workInfo?.(bound) : null;
  const workDetail = impact?.works.find(work => work.id === model.workDetail);
  if (workDetail) {
    const title = workDetail.title || workDetail.goal || '未命名工作';
    return `<section class="desk-import-body desk-import-work-detail"><div class="desk-import-scroll"><h3>${e(title)}</h3>
      <p>当前仍归属 ${e(relationship(itemId))}</p>${workDetail.goal && workDetail.goal !== title ? `<p>${e(workDetail.goal)}</p>` : ''}
      <p>本次结构调整保留这项工作的原归属、依据及对话。</p></div><footer class="desk-import-actions">${button('返回拆分预览', 'back-impact')}</footer></section>`;
  }
  return `<div class="desk-import-body"${busy ? ' aria-busy="true"' : ''}>
    <div class="desk-import-scroll" data-import-scroll>
    <header class="desk-import-head"><div><h3>${e(value.project.name)}</h3><p>${preview ? '核对本次导入的结构和材料' : value.manifestPath ? e(value.manifestPath) : '工程清单'}</p></div>
      ${preview && !writeHere ? `<p>${canExport ? '工程目录只读。可以下载清单和材料。' : '当前连接可阅读，保存需要工程写入权限。'}</p>` : ''}</header>
    ${preview ? renderAnalysisGuide(model) : ''}
    ${renderManifestChoice(model)}
    <div class="desk-import-grid">
      <nav aria-label="工程目录" class="desk-import-index">
        ${button('项目说明与材料', 'module', '', `aria-pressed="${!item}"`)}
        ${items.length ? `<ul>${items.map(row => { const id = idOf(row); const label = labels.get(id); return `<li>
          ${button(label.name, 'module', id, `aria-pressed="${id === itemId}"`)}
          ${label.qualifier ? `<small>${e(label.qualifier)}</small>` : ''}
          ${row.archived ? '<small>已结束职责</small>' : basesById.get(id) ? `<small>${e(basesById.get(id))}</small>` : ''}</li>`; }).join('')}</ul>` : ''}
        ${editable ? button('新增模块', 'add') : ''}
        ${docs.length ? `<h3>资料原件</h3><ul>${docs.map(doc => {
          const index = documentIndex(refs, doc);
          return index < 0 ? '' : docChoice({ ...refs[index], ...doc }, docName(doc), index, model.docIndex === index, preview && !referenced.has(refKey(doc)));
        }).join('')}</ul>` : ''}
      </nav>
      <section class="desk-import-reading" aria-label="工程原文与归属">
        ${item ? `<div class="desk-import-module"><h3>${e(labels.get(itemId)?.name || nameOf(item))}</h3>
          ${original?.summary && original.summary !== item.description ? `<p>${e(original.summary)}</p>` : ''}
          ${item.parentCandidateId || item.parentId ? `<p>归属 ${e(relationship(item.parentCandidateId || item.parentId))}</p>` : ''}
          ${list(original?.dependsOn).map(edge => {
            const index = refs.findIndex(ref => refKey(ref) === refKey(edge.source));
            return `<p>依赖 ${e(relationship(edge.candidateId || edge.module))}${index < 0 ? '' : ' ' + button('查看依赖来源', 'read', index)}</p>`;
          }).join('')}
          ${!preview && bound && canOpenModule ? button('打开模块与工作对话', 'bound', bound) : ''}
          ${!preview && !bound && canDiscuss ? button('打开项目原生对话', 'discuss') : ''}</div>` : ''}
        ${preview?.structure && item?.id ? renderWorkImpact(impact, relationship(itemId)) : ''}
        <p class="desk-import-doc-assignment" data-import-doc-assignment><strong>${item ? '选定的模块说明' : '选定的项目说明'}</strong>
          <span>${scopeItem.doc ? e(refName(scopeItem.doc)) : preview ? '尚未选定，保存时生成说明' : '尚未指定'}</span></p>
        <div data-import-document-view>${renderDocumentView(model)}</div>
        ${editable ? `<details class="desk-import-manual"${model.manualOpen ? ' open' : ''}><summary>手动调整候选</summary>${editFields(model, scopeItem, refs, refName)}</details>` : ''}
      </section>
    </div>
    <section class="desk-import-footer">
      ${feedback ? `<p role="status">${e(feedback)}</p>` : ''}
      ${renderIssues(result?.issues ?? value.issues)}
      ${list(preview?.scopeChanges).length ? `<section class="desk-import-issues"><h3>重读后发现的材料变化</h3><ul>${preview.scopeChanges.map(change =>
        `<li>${e({ added: '新增，归属待定', changed: '原件已改', missing: '原件缺失' }[change.scope] || change.scope)} <code>${e(change.path)}</code></li>`).join('')}</ul></section>` : ''}
      ${list(preview?.possibleRelationships).length ? `<section class="desk-import-issues"><h3>可能移动过的材料</h3><ul>${preview.possibleRelationships.map(move =>
        `<li><code>${e(move.previousPath)}</code> → <code>${e(move.path)}</code>，待核对</li>`).join('')}</ul></section>` : ''}
      ${preview && list(model.checked?.structureChanges).length ? `<details class="desk-import-files" open><summary>将处理的模块 · ${model.checked.structureChanges.length}</summary><ul>${model.checked.structureChanges.map(row =>
        `<li><strong>${e(structureActions[row.action] || row.action)}</strong><span>${e(row.name)}</span></li>`).join('')}</ul></details>` : ''}
      ${preview && model.checked ? filePlan(model.checked) : ''}
      ${bindingStatus(opened) ? `<p>${e(bindingStatus(opened))}</p>` : ''}
      ${renderIssues(opened?.binding?.issues)}
    </section>
    </div>
      <footer class="desk-import-actions" aria-label="工程导入操作">
        ${preview && model.checked && !blocked && writeHere ? `<button type="button" class="btn${model.analysisCapability?.status === 'available' ? '' : ' primary'}" data-import-action="save">${defaultModule ? '直接保存为一个模块' : '直接保存工程结构'}</button>` : ''}
        ${preview && editable && !model.checked ? button('核对文件变更', 'check') : ''}
        ${preview ? button('重新读取工程', 'retry') : ''}
        ${!preview && savedStructure(opened) ? button('重新读取清单', 'reload') : ''}
        ${preview && model.canRestart ? button('重新开始预览', 'restart') : ''}
        ${preview && model.checked && !blocked && canExport ? button('下载清单和材料', 'export') : ''}
        ${!preview && opened?.writable === true && canWrite ? button('调整模块', 'adjust') : ''}
        ${!preview && opened?.writable === true && opened.bindable === true && canBind && canWrite && bindingStatus(opened) && savedStructure(opened) ? button('核对并关联本机工作模块', 'bind') : ''}
        ${!preview && !savedStructure(opened) ? button('预览工程导入', 'adjust') : ''}
      </footer>
  </div>`;
}

export function createProjectImportController({ adapter, scope, render, dialog, closeDialog, isLive, isVisible, canDiscuss, openModule, discuss, refresh, manifestPath, initialOpen, workInfo,
  canAnalyzeDiscussion, openAnalysisDiscussion, focusAnalysisDiscussion, shouldAutoOpen, analysisPollMs = 1200 }) {
  let active, modal;
  let openOnEntry = Boolean(initialOpen);
  const forgetModal = () => {
    const panel = modal?.panel;
    modal = null;
    if (panel) queueMicrotask(() => { if (panel.isConnected) closeDialog?.(panel); });
  };
  const current = () => {
    const key = scope?.();
    if (key !== active?.key) {
      clearTimeout(active?.analysis?.timer);
      forgetModal();
      active = key ? { key, opened: null, manifestPath: manifestPath?.() || '', loading: null } : null;
    } else if (active && !active.explicitManifest && !active.manifestPath && manifestPath?.()) {
      active.manifestPath = manifestPath();
      active.opened = active.loading = null;
    }
    return active;
  };
  const available = () => Boolean(adapter?.inspect && adapter.open && adapter.read && current() && adapter.available?.() !== false);
  const writable = () => Boolean(adapter?.save && isLive?.() !== false);
  const exportable = () => Boolean(adapter?.export && isLive?.() !== false);

  function manifestInput(path) { return path ? { manifestPath: path } : {}; }

  function analysisPin(preview, path) {
    return { ...manifestInput(path), previewId: preview.previewId, previewToken: preview.previewToken };
  }

  function clearAnalysis(state) {
    clearTimeout(state.analysis?.timer);
    state.analysis = null;
  }

  async function endAnalysis() {
    const state = current();
    const job = state?.analysis;
    if (!job || job.ending || !adapter?.endAnalysis) return false;
    const same = () => current() === state && state.analysis === job;
    job.ending = true;
    job.endError = '';
    render?.();
    try {
      const result = await adapter.endAnalysis({ ...job.pin, analysisId: job.analysisId });
      if (!same()) return false;
      if (result?.status === 'ended') {
        clearAnalysis(state);
        render?.();
        return true;
      }
      job.endError = result?.reason || result?.issues?.[0]?.message || '暂未收到结束回执，可以重试。';
    } catch {
      if (same()) job.endError = '暂未收到结束回执，可以重试。';
    } finally {
      if (same()) {
        job.ending = false;
        render?.();
        scheduleAnalysis(state);
      }
    }
    return false;
  }

  function permitAnalysis(state) {
    if (!canAnalyzeDiscussion?.() || !adapter?.beginAnalysis || !adapter?.readAnalysis || !adapter?.analysisCapability) {
      return Promise.resolve({ status: 'unavailable' });
    }
    state.analysisCapability ??= Promise.resolve().then(() => adapter.analysisCapability()).catch(() => ({ status: 'unavailable' }));
    return state.analysisCapability;
  }

  function scheduleAnalysis(state, immediate = false) {
    const job = state.analysis;
    if (!job || job.ending || job.status !== 'pending' || job.timer || job.checking || isVisible?.() === false) return;
    if (!immediate) {
      job.timer = setTimeout(() => { job.timer = null; scheduleAnalysis(state, true); }, analysisPollMs);
      job.timer.unref?.();
      return;
    }
    if (current() !== state) return;
    job.checking = true;
    void Promise.resolve().then(() => adapter.readAnalysis({ ...job.pin, analysisId: job.analysisId })).then(result => {
      if (current() !== state || state.analysis !== job || job.status !== 'pending' || job.ending) return;
      let changed = false;
      if (result?.status === 'ready') {
        const turn = result.requestRef;
        const preview = result.preview;
        if (result.analysisId !== job.analysisId || (result.targetSessionId || result.sessionId) !== job.sessionId ||
            turn?.sessionId !== job.sessionId || !Number.isSafeInteger(turn.turnId) || turn.turnId < 1 ||
            preview?.previewId !== job.pin.previewId || (preview?.manifestPath || defaultManifest) !== (job.pin.manifestPath || defaultManifest) ||
            !preview.previewToken || preview.status !== 'preview' || !preview.project || preview?.analysis?.status !== 'verified' ||
            !preview.analysis.selection || !Array.isArray(preview.analysis.evidence)) {
          job.status = 'unavailable';
          job.reason = '暂时无法核对助手候选是否来自本项目的原生对话。';
        } else if (turn.turnId > (job.previousTurn ?? 0)) {
          job.status = 'ready';
          job.reason = null;
          job.preview = preview;
          job.requestRef = turn;
        }
      } else if (result?.status === 'pending') {
        const reason = typeof result.reason === 'string' && result.reason ? result.reason : null;
        changed = reason !== job.reason;
        if (changed) job.reason = reason;
      } else if (result?.status === 'stale' || result?.status === 'unavailable' || result?.status === 'conflict') {
        job.status = result.status === 'unavailable' ? 'unavailable' : 'stale';
        const correction = list(result.issues).map(issue => analysisCorrections[issue.code]).find(Boolean);
        job.reason = correction || result.issues?.[0]?.message || result.reason ||
          (job.status === 'stale' ? '预览材料已变化，请重读工程后再请助手整理。' : '暂时无法读取助手候选。');
      }
      if (job.status !== 'pending' || changed) {
        render?.();
        modal?.analysisChanged?.(job);
      }
    }, () => {
      if (current() !== state || state.analysis !== job || job.ending) return;
      job.status = 'unavailable';
      job.reason = '暂时无法读取助手候选。';
      render?.();
    }).finally(() => {
      job.checking = false;
      if (current() === state && state.analysis === job) scheduleAnalysis(state);
    });
  }

  function analysisCard() {
    if (!available() || !active.analysis) return '';
    const job = active.analysis;
    const ready = job.status === 'ready';
    const pending = job.status === 'pending';
    const status = job.ending ? '正在结束本次整理…' : job.endError || (ready ? '核对组织方式、引用原文和采用后的变化。' : pending ?
      job.reason || '请在本项目对话说出适配目标，或请助手按现有材料整理。' : job.reason || '正在核对本项目的原生对话。');
    const disabled = job.ending ? 'disabled' : '';
    return `<section class="desk-import-analysis-guide" aria-label="工程导入候选" data-project-import-analysis>
      <div><h3>${ready ? '助手已整理工程候选' : '工程导入'}</h3>
      <p role="status">${e(status)}</p></div>
      <div class="desk-import-analysis-actions">
        ${outButton(ready ? '核对助手候选' : '查看导入预览', ready ? 'project-import-analysis' : 'project-import-analysis-source', disabled)}
        ${adapter.endAnalysis ? outButton('结束本次整理', 'project-import-analysis-end', disabled) : ''}
      </div>
    </section>`;
  }

  function openSaved(state = current(), refreshUi = true) {
    if (!state || !available()) return;
    if (state.loading) return state.loading;
    const path = state.manifestPath;
    const pending = Promise.resolve().then(() => adapter.open(manifestInput(path))).catch(() => ({ status: 'unavailable' }));
    state.loading = pending.then(result => {
      if (state.manifestPath !== path) return result;
      state.opened = result ?? { status: 'unavailable' };
      state.loading = null;
      if (refreshUi && current() === state && isVisible?.() !== false) render?.();
      return state.opened;
    });
    return state.loading;
  }

  const sync = () => {
    if (!available() || isVisible?.() === false) return;
    if (openOnEntry) {
      openOnEntry = false;
      const state = active;
      queueMicrotask(() => { if (current() === state && !modal && isVisible?.() !== false) void show('open'); });
    }
    if (!active.opened && !active.loading && shouldAutoOpen?.() !== false) void openSaved();
    modal?.refreshCapability?.();
    scheduleAnalysis(active);
  };

  function section() {
    if (!available()) return '';
    const opened = active.opened;
    if (!savedStructure(opened)) return `<div class="desk-import-home-entry">${outButton(
      opened?.status === 'conflict' ? '核对工程清单' : '预览工程导入', 'project-import')}</div>`;
    const items = rows(opened).filter(module => !module.archived);
    const labels = moduleLabels(items);
    return `<section class="desk-import-home" aria-label="工程说明与模块"><header><h2>工程说明与模块</h2>
      ${outButton('查看工程资料', 'project-import')}${opened.writable === true && writable() ? outButton('调整模块', 'project-import-adjust') : ''}</header>
      ${opened.project.doc ? `<p>${outButton(entryLabels([opened.project.doc], opened.project)(opened.project.doc), 'project-import-project-doc')}</p>` : ''}
      ${items.length ? `<ul>${items.slice(0, 6).map(item => `<li>${outButton(labels.get(idOf(item)).name, `project-import-module:${encode(idOf(item))}`)}${labels.get(idOf(item)).qualifier ? `<small>${e(labels.get(idOf(item)).qualifier)}</small>` : ''}</li>`).join('')}</ul>` : ''}
      ${items.length > 6 ? `<p>工程清单共 ${items.length} 个模块。</p>` : ''}</section>`;
  }

  function moduleSection(id, { responsibility } = {}) {
    if (!available() || !savedStructure(active.opened)) return '';
    const item = rows(active.opened).find(module => exactBinding(active.opened, module.id) === id);
    const docs = itemDocuments(item);
    if (!docs.length) return '';
    const recent = recentDocument(active, active.opened, item);
    const isRecent = doc => recent && refKey(doc) === refKey(recent);
    const ordered = [...docs].sort((left, right) => {
      const rank = doc => generatedExplanation(doc) ? 2 : isRecent(doc) ? 0 : 1;
      return rank(left) - rank(right);
    });
    const label = entryLabels(docs, null, [item]);
    const scope = typeof responsibility === 'string' ? responsibility.trim() : '';
    const hasResponsibility = scope && !/^职责待确认[。.]?$/u.test(scope);
    return `<section class="desk-import-module-docs" aria-labelledby="desk-import-module-docs-title">
      <header class="desk-panel-title"><h2 id="desk-import-module-docs-title">模块说明与原件</h2></header>
      ${!hasResponsibility ? '<p class="desk-import-module-guide">先打开现有资料，核对这个模块处理的事项和已有约定。</p>' : ''}
      <ul>${ordered.map(doc => `<li${isRecent(doc) ? ' data-import-recent-original' : ''}>
        ${outButton(label(doc), `project-import-document:${encode(JSON.stringify([item.id, doc.path, doc.locator || '']))}`, isRecent(doc) ? 'aria-describedby="desk-import-recent-original"' : '')}
        ${isRecent(doc) ? '<small id="desk-import-recent-original">上次阅读</small>' : ''}</li>`).join('')}</ul>
    </section>`;
  }

  async function show(mode, moduleId, requestedRef) {
    if (!available() || !dialog) return;
    const state = current();
    const panel = dialog(mode === 'analysis' ? '核对助手候选' : '工程导入与资料', '<div data-project-import-dialog><div class="desk-import-scroll"><p role="status">正在读取当前工程…</p></div></div>');
    const body = panel?.querySelector?.('[data-project-import-dialog]');
    if (!body) return;
    panel.classList?.add('desk-import-dialog');
    const model = { panel, refs: [], busy: true, itemId: moduleId, created: new Set(), docIndex: -1,
      manifestPath: state.manifestPath, autoReviewDefault: adapter.autoReviewDefault === true };
    modal = model;
    const still = () => current() === state && modal === model && panel.isConnected;
    const marker = element => element?.dataset?.importAction ? [element.dataset.importAction, element.dataset.importValue ?? ''] : [];
    const relocate = (action, value = '') => {
      const button = [...body.querySelectorAll('[data-import-action]')].find(el => el.dataset.importAction === action && (el.dataset.importValue ?? '') === value);
      button?.focus({ preventScroll: true });
    };
    const paint = (next = []) => {
      if (!still()) return;
      const tab = marker(panel.getRootNode().activeElement);
      const previousScroll = body.querySelector('[data-import-scroll]')?.scrollTop;
      model.assignOpen = Boolean(body.querySelector('.desk-import-assign[open]'));
      model.manifestChoiceOpen = Boolean(body.querySelector('.desk-import-manifest[open]'));
      model.manualOpen = Boolean(body.querySelector('.desk-import-manual[open]'));
      body.innerHTML = renderPanel(model, writable(), exportable(), Boolean(adapter.bind), canDiscuss?.(), Boolean(openModule), workInfo);
      const scroll = body.querySelector('[data-import-scroll]');
      if (scroll && Number.isFinite(previousScroll)) scroll.scrollTop = previousScroll;
      if (model.busy) body.querySelectorAll('button,input,select,textarea').forEach(el => { el.disabled = true; });
      if (next.length || tab.length) relocate(...(next.length ? next : tab));
    };
    function selectDoc(index, focusAfter, explicit = false) {
      const ref = model.refs[index];
      const source = model.preview;
      const moduleId = model.itemId;
      const serial = Symbol();
      model.docRead = serial;
      model.docIndex = index;
      model.document = null;
      model.documentIssues = null;
      model.readFeedback = ref ? '正在读原件…' : '';
      paint(focusAfter);
      if (!ref) return;
      const reader = body.querySelector('[data-import-read-title]');
      const scrolling = body.querySelector('[data-import-scroll]');
      if (explicit && reader && scrolling && reader.getBoundingClientRect().bottom > scrolling.getBoundingClientRect().bottom) {
        reader.focus({ preventScroll: true });
        reader.scrollIntoView({ block: 'start', behavior: 'instant' });
      }
      const input = { ...refInput(ref), ...manifestInput(model.manifestPath) };
      if (source) Object.assign(input, { previewId: source.previewId, previewToken: source.previewToken });
      const repaintDocument = () => {
        const region = body.querySelector('[data-import-document-view]');
        if (!region) return;
        const focusedTitle = panel.getRootNode().activeElement?.matches?.('[data-import-read-title]');
        region.innerHTML = renderDocumentView(model);
        if (focusedTitle) region.querySelector('[data-import-read-title]')?.focus({ preventScroll: true });
      };
      void Promise.resolve().then(() => adapter.read(input)).then(result => {
        if (!still() || model.docRead !== serial) return;
        model.document = result?.document;
        model.documentIssues = result?.issues;
        model.readFeedback = result?.document ? '' : '当前无法读取这份原件。';
        if (explicit && moduleId && model.document?.status === 'readable' && refKey(model.document) === refKey(ref) &&
            !generatedExplanation(ref) && (model.document.textSha256 || model.document.byteSha256)) {
          const { path, locator, textSha256, byteSha256 } = model.document;
          const original = { path, locator, textSha256, byteSha256 };
          if (source) model.explicitRead = { source, moduleId, document: original };
          else if (recordSavedReading(model.opened, moduleId, original)) render?.();
        }
        repaintDocument();
      }, () => {
        if (!still() || model.docRead !== serial) return;
        model.readFeedback = '当前无法读取这份原件。';
        repaintDocument();
      });
    }
    function recordSavedReading(opened, moduleId, document) {
      const item = rows(opened).find(row => row.id === moduleId);
      if (!savedStructure(opened) || !opened.manifestPath || !exactDocument(item, document)) return;
      const previous = recentDocument(state, opened, item);
      if (previous && refKey(previous) === refKey(document)) return;
      state.recent = { projectId: opened.project.id, manifestPath: opened.manifestPath, moduleId, document };
      return true;
    }
    function selectItem(itemId, next) {
      if (itemId && !(model.selection?.modules ?? rows(model.preview ?? model.opened)).some(row => idOf(row) === itemId)) itemId = '';
      model.itemId = itemId;
      model.assignOpen = false;
      const value = model.preview ?? model.opened;
      const item = itemId ? (model.selection?.modules ?? rows(value)).find(row => idOf(row) === itemId) : model.selection?.project ?? value?.project;
      const requested = requestedRef && itemDocuments(item).find(ref => refKey(ref) === refKey(requestedRef));
      const recent = !model.preview && itemId && recentDocument(state, model.opened, item);
      const candidate = requested || recent || item?.doc || list(item?.sources)[0]?.doc;
      requestedRef = null;
      selectDoc(documentIndex(model.refs, candidate), next, Boolean(requested));
    }
    function useResult(value) {
      model.analysis = null;
      model.requestRef = null;
      model.preview = value?.status === 'preview' ? value : null;
      model.opened = model.preview ? state.opened : value;
      model.result = value;
      model.refs = documents(value);
      model.selection = model.preview ? selectionFor(value) : null;
      model.selectionEdited = false;
      model.checked = list(model.preview?.fileChanges).length ? model.preview : null;
      model.checkedSelection = undefined;
      model.operationKey = null;
      model.exportKey = null;
      model.feedback = value?.project ? '' : value?.status === 'conflict' ? '工程清单有冲突，请核对受影响的文件。' : '当前无法读取工程资料。';
      model.busy = false;
      model.analysisJob = model.preview && state.analysis?.pin.previewId === model.preview.previewId ? state.analysis : null;
      const itemId = model.itemId || (model.preview && rows(value).length === 1 ? idOf(rows(value)[0]) : '');
      selectItem(itemId, [itemId ? 'module' : value?.project ? 'module' : 'retry', itemId]);
    }
    model.analysisChanged = job => {
      if (still() && !model.busy && !model.selectionEdited && !model.analysis && model.analysisJob === job) paint();
    };
    model.refreshCapability = () => {
      if (!still() || model.busy || !model.preview || model.selectionEdited || model.analysis || !canAnalyzeDiscussion?.() || state.analysisCapability) return;
      void permitAnalysis(state).then(capability => {
        if (!still() || model.selectionEdited || model.busy) return;
        model.analysisCapability = capability;
        paint();
      });
    };
    function reviewAnalysis() {
      const job = state.analysis;
      if (job?.status !== 'ready') return;
      const checked = { ...job.preview, writable: job.preview.writable ?? job.writable };
      model.preview = model.checked = checked;
      model.opened = state.opened;
      model.result = checked;
      model.analysis = checked.analysis;
      model.analysisJob = job;
      model.canEndAnalysis = Boolean(adapter.endAnalysis);
      model.requestRef = job.requestRef;
      model.refs = documents(checked);
      model.selection = analysisSelection(checked);
      model.checkedSelection = checked.analysis.selection;
      model.docIndex = -1;
      model.document = null;
      model.documentIssues = null;
      model.operationKey = null;
      model.feedback = '';
      model.busy = false;
      paint(['save']);
    }
    async function openAnalysis(revise = false) {
      if (!model.preview || model.analysisCapability?.status !== 'available' || !openAnalysisDiscussion) return;
      const currentJob = model.analysisJob;
      let job = ['stale', 'unavailable'].includes(currentJob?.status) ? null : currentJob;
      model.busy = true;
      model.analysisError = '';
      model.feedback = '正在核对本项目的原生对话…';
      paint();
      try {
        if (!currentJob && adapter.autoReviewDefault === true && !model.selectionEdited && (model.manifestPath || defaultManifest) === defaultManifest) {
          const sessionId = await openAnalysisDiscussion();
          if (!still()) return;
          if (!sessionId) {
            model.analysisError = '暂时无法核对本项目原生对话，请重试。';
            return;
          }
          closeDialog?.(panel);
          focusAnalysisDiscussion?.(sessionId);
          return;
        }
        if (!job) {
          const pin = analysisPin(model.preview, model.manifestPath);
          const started = await adapter.beginAnalysis(pin);
          if (!still()) return;
          if (!started?.analysisId || !started.targetSessionId) {
            model.analysisError = started?.reason || started?.issues?.[0]?.message || '暂时无法准备这次工程分析。';
            return;
          }
          job = { status: 'opening', pin, analysisId: started.analysisId, sessionId: started.targetSessionId, writable: model.preview.writable,
            sourcePreview: model.preview };
          model.analysisJob = state.analysis = job;
        }
        const opened = await openAnalysisDiscussion(job.sessionId);
        if (!still()) return;
        if (opened !== job.sessionId) {
          model.analysisError = '暂时无法核对本项目原生对话，请重试。';
          job.resumeError = true;
          return;
        }
        job.resumeError = false;
        job.reason = null;
        if (revise && job.requestRef) job.previousTurn = job.requestRef.turnId;
        job.status = 'pending';
        closeDialog?.(panel);
        render?.();
        focusAnalysisDiscussion?.(job.sessionId);
        scheduleAnalysis(state, true);
      } catch {
        if (still()) model.analysisError = '暂时无法准备这次工程分析。';
      } finally {
        if (still()) {
          model.busy = false;
          model.feedback = model.analysis ? model.analysisError : '';
          paint([revise ? 'analysis-revise' : 'analysis-start']);
        }
      }
    }
    const previewInput = () => ({ ...manifestInput(model.manifestPath), previewId: model.preview.previewId, previewToken: model.preview.previewToken });
    const selectPayload = () => model.checkedSelection ? { selection: model.checkedSelection } : {};
    const markEdited = () => {
      model.selectionEdited = true;
      model.checked = null;
      model.operationKey = null;
      model.exportKey = null;
      model.feedback = '';
      body.querySelectorAll('.desk-import-files').forEach(el => el.remove());
      body.querySelector('[data-import-action="export"]')?.remove();
      const proceed = body.querySelector('[data-import-action="save"]');
      if (proceed) { proceed.dataset.importAction = 'check'; proceed.textContent = '核对文件变更'; }
      else if (!body.querySelector('[data-import-action="check"]')) {
        body.querySelector('.desk-import-actions')?.insertAdjacentHTML('beforeend', button('核对文件变更', 'check'));
      }
    };
    async function inspect(restart) {
      const previous = restart && model.preview;
      const edits = previous && model.selectionEdited ? pendingSelection(model) : null;
      model.busy = true;
      model.feedback = '正在检查项目里的材料与文件…';
      paint();
      try {
        const [result, capability] = await Promise.all([
          adapter.inspect(previous ? { ...previewInput(), refresh: true } : manifestInput(model.manifestPath)),
          permitAnalysis(state),
        ]);
        if (!still()) return;
        model.analysisCapability = capability;
        if (previous && result?.status !== 'preview') {
          model.result = result;
          model.feedback = '尚未重读原范围，可以从当前工程重新开始预览。';
          model.busy = false;
          model.checked = null;
          model.canRestart = true;
          return paint(['retry']);
        }
        if (previous && previous.previewId === state.analysis?.pin.previewId && result?.previewId !== previous.previewId) clearAnalysis(state);
        model.canRestart = false;
        useResult(result);
        if (edits) {
          const affected = new Set(list(result.scopeChanges).map(row => row.path));
          const mergeEdits = (defaults, edit = {}) => {
            const { doc, sources, ...values } = edit;
            return { ...defaults, ...values,
              ...(doc && !affected.has(doc.path) ? { doc } : {}),
              ...(sources ? { sources: sources.filter(source => !affected.has(source.doc.path)) } : {}),
            };
          };
          model.selection.project = mergeEdits(model.selection.project, edits.project);
          const byId = new Map(edits.modules.map(item => [idOf(item), item]));
          model.selection.modules = [...model.selection.modules.map(item => mergeEdits(item, byId.get(idOf(item)))),
            ...edits.modules.filter(item => model.created.has(idOf(item))).map(item => mergeEdits({}, item))];
          model.selectionEdited = true;
          model.checked = null;
          paint(['check']);
        }
      } catch {
        if (!still()) return;
        model.busy = false;
        model.feedback = '当前无法预览这个工程，请核对连接后再试。';
        if (restart) model.checked = null;
        paint(['retry']);
      }
    }
    async function check() {
      if (model.selection.modules.some(item => !item.name?.trim()) || !model.selection.project.name?.trim()) {
        model.feedback = '请填写工程和各模块的名称。';
        paint(['check']);
        return;
      }
      model.busy = true;
      model.feedback = '正在核对修改后的文件清单…';
      paint();
      try {
        const selection = pendingSelection(model);
        const checked = await adapter.inspect({ ...previewInput(), selection });
        if (!still()) return;
        model.checked = checked?.status === 'preview' && list(checked.fileChanges).length ? checked : null;
        model.result = checked;
        model.checkedSelection = selection;
        model.feedback = model.checked ? '' : '请核对列出的变更，再重新读取工程。';
      } catch { model.feedback = '文件清单暂未核对成功。'; }
      finally { if (still()) { model.busy = false; paint([model.checked ? 'save' : 'check']); } }
    }
    async function save() {
      if (!model.preview || !model.checked || !writable() || model.preview.writable !== true) return;
      const reading = model.explicitRead;
      model.operationKey ??= globalThis.crypto.randomUUID();
      model.busy = true;
      model.feedback = '正在保存并读回工程结构…';
      paint();
      try {
        const result = await adapter.save({ ...previewInput(), operationKey: model.operationKey, ...selectPayload() });
        if (!still()) return;
        if (result?.status !== 'saved' || !savedStructure(result)) {
          model.result = result;
          model.checked = result?.status === 'conflict' ? null : model.checked;
          model.feedback = '未确认保存。核对列出的文件及结果后再继续。';
          return;
        }
        state.manifestPath = model.manifestPath;
        state.opened = result;
        clearAnalysis(state);
        const savedId = result.candidateMap?.[model.itemId];
        if (savedId && reading?.source === model.preview && reading.moduleId === model.itemId &&
            (!model.preview.project?.id || model.preview.project.id === result.project.id) &&
            (model.preview.manifestPath || model.manifestPath || defaultManifest) === result.manifestPath) {
          recordSavedReading(result, savedId, reading.document);
        }
        model.itemId = savedId || rows(result).find(row => !row.archived)?.id || '';
        useResult(result);
        model.feedback = '工程结构已保存并读回。';
        render?.();
        if (result.binding?.status === 'bound') await refresh?.();
      } catch {
        if (still()) model.feedback = '暂未收到保存结果。可以按同一份预览再查一次结果。';
      } finally { if (still()) { model.busy = false; paint([model.preview ? 'save' : 'module', model.preview ? '' : model.itemId]); } }
    }
    async function exportProject() {
      if (!exportable() || !model.preview || !model.checked) return;
      model.exportKey ??= globalThis.crypto.randomUUID();
      model.busy = true;
      model.feedback = '正在整理可移交的清单和材料…';
      paint();
      try {
        const result = await adapter.export({ ...previewInput(), operationKey: model.exportKey, ...selectPayload() });
        if (!still()) return;
        model.result = result;
        const downloaded = result?.status === 'exported' && downloadImport(panel.ownerDocument, result.download);
        model.feedback = downloaded ? '已经下载导出包。清单还待写入原工程。' : '暂未得到可下载的导出包，请核对列出的文件。';
      } catch { if (still()) model.feedback = '暂未完成导出，可以按这份预览重试。'; }
      finally { if (still()) { model.busy = false; paint(['export']); } }
    }
    async function bind() {
      if (!adapter.bind || !writable() || model.opened?.writable !== true || model.opened?.bindable !== true || !savedStructure(model.opened)) return;
      model.busy = true;
      model.feedback = '正在核对本机项目与已保存结构…';
      paint();
      try {
        const bindingResult = await adapter.bind({ ...manifestInput(model.manifestPath), structureId: model.opened.structure.id,
          manifestSha256: model.opened.manifestSha256 });
        if (!still()) return;
        if (bindingResult?.binding) {
          state.opened = model.opened = { ...model.opened, binding: bindingResult.binding };
          render?.();
          if (bindingResult.binding.status === 'bound') await refresh?.();
          model.feedback = bindingResult.binding.status === 'bound' ? '本机工作模块已关联。' : '';
        } else {
          model.result = bindingResult;
          model.feedback = '本机关联暂未核对成功，工程原件仍可阅读。';
        }
      } catch { model.feedback = '本机关联暂未核对成功，工程原件仍可阅读。'; }
      finally { if (still()) { model.busy = false; paint([model.opened?.binding?.status === 'bound' ? 'module' : 'bind', model.opened?.binding?.status === 'bound' ? model.itemId ?? '' : '']); } }
    }

    body.addEventListener('click', async event => {
      const target = event.target.closest?.('[data-import-action]');
      if (!target || !still() || model.busy) return;
      const { importAction: action, importValue: value = '' } = target.dataset;
      if (action === 'read') return selectDoc(Number(value), ['read', value], true);
      if (action === 'module') return selectItem(value, ['module', value]);
      if (action === 'read-manifest') {
        const path = body.querySelector('[data-import-manifest]')?.value.trim() || '';
        if (path && (/[\\:\u0000-\u001f]/u.test(path) || path.split('/').some(part => !part || part === '..' || part === '.'))) {
          model.pathFeedback = '请填写项目内的相对路径，目录使用「/」分隔。';
          model.manifestPathInput = path;
          return paint(['read-manifest']);
        }
        if ((state.manifestPath || defaultManifest) !== (path || defaultManifest)) clearAnalysis(state);
        model.manifestPath = path;
        model.manifestPathInput = undefined;
        model.pathFeedback = '';
        state.explicitManifest = true;
        state.manifestPath = path;
        state.opened = null;
        state.loading = null;
        model.busy = true;
        model.feedback = '正在读取指定的工程清单…';
        paint();
        const ready = await openSaved(state, false);
        if (!still()) return;
        if (savedStructure(ready) || ready?.status === 'conflict') {
          useResult(ready);
          render?.();
        } else {
          await inspect(true);
        }
        return;
      }
      if (action === 'adjust' || action === 'retry') return inspect(true);
      if (action === 'analysis-start') return openAnalysis();
      if (action === 'review-analysis') return reviewAnalysis();
      if (action === 'analysis-revise') return openAnalysis(true);
      if (action === 'analysis-end') {
        model.busy = true;
        model.feedback = '正在结束本次整理…';
        paint();
        if (await endAnalysis()) {
          if (still()) closeDialog?.(panel);
        } else if (still()) {
          model.busy = false;
          model.feedback = model.analysisJob?.endError || '暂未收到结束回执，可以重试。';
          paint(['analysis-end']);
        }
        return;
      }
      if (action === 'reload') {
        model.busy = true;
        model.feedback = '正在重新读取工程清单…';
        paint();
        const ready = await openSaved(state, false);
        if (!still()) return;
        useResult(ready);
        render?.();
        return;
      }
      if (action === 'restart') return inspect(false);
      if (action === 'check') return check();
      if (action === 'save') return save();
      if (action === 'bind') return bind();
      if (action === 'export') return exportProject();
      if (action === 'work-impact') {
        model.workReturnScroll = body.querySelector('[data-import-scroll]')?.scrollTop;
        model.workDetail = value;
        return paint(['back-impact']);
      }
      if (action === 'back-impact') {
        const prior = model.workDetail;
        model.workDetail = null;
        paint();
        const scroll = body.querySelector('[data-import-scroll]');
        if (scroll && Number.isFinite(model.workReturnScroll)) scroll.scrollTop = model.workReturnScroll;
        return relocate('work-impact', prior);
      }
      if (action === 'bound') {
        const origin = target;
        if (await openModule?.(value, () => still() && exactBinding(model.opened, model.itemId) === value, () => closeDialog?.(panel))) return;
        if (!still()) return;
        model.feedback = '暂时读不到已关联的本机模块，原件仍可查阅。';
        return paint(marker(origin));
      }
      if (action === 'discuss') { closeDialog?.(panel); return discuss?.(); }
      if (action === 'add' && model.preview && (writable() || exportable())) {
        const candidateId = `new-${globalThis.crypto.randomUUID()}`;
        model.selection.modules.push({ candidateId, name: '', sources: [] });
        model.created.add(candidateId);
        markEdited();
        selectItem(candidateId, ['module', candidateId]);
        body.querySelector('[data-import-field="name"]')?.focus();
      }
      if (action === 'remove' && model.created.has(value)) {
        model.selection.modules = model.selection.modules.filter(row => idOf(row) !== value);
        model.created.delete(value);
        markEdited();
        selectItem('', ['add']);
      }
    });
    function edit(event) {
      if (!still() || model.busy || !model.selection || (!writable() && !exportable())) return;
      const field = event.target.dataset.importField;
      const source = event.target.dataset.importSource;
      const item = model.selection.modules.find(row => idOf(row) === model.itemId) ?? model.selection.project;
      const changed = event.type === 'change';
      if (source !== undefined && changed) {
        const ref = model.refs[Number(source)];
        if (!ref) return;
        const existing = list(item.sources).filter(row => refKey(row.doc) !== refKey(ref));
        item.sources = event.target.checked ? [...existing, { doc: ref, basis: 'confirmed' }] : existing;
      } else if (['name', 'description'].includes(field) && !changed) item[field] = event.target.value;
      else if (field === 'locator' && !changed && item.doc) item.doc = { ...item.doc, locator: event.target.value };
      else if (field === 'archived' && changed) item.archived = event.target.checked;
      else if (field === 'parentCandidateId' && changed) item[field] = event.target.value || null;
      else if (field === 'doc' && changed && event.target.value !== '') {
        item.doc = model.refs[Number(event.target.value)];
        markEdited();
        selectDoc(Number(event.target.value));
        body.querySelector('[data-import-field="doc"]')?.focus();
        return;
      }
      else return;
      model.assignOpen = Boolean(body.querySelector('.desk-import-assign[open]'));
      markEdited();
    }
    body.addEventListener('input', edit);
    body.addEventListener('change', edit);
    if (mode === 'analysis' && state.analysis?.status === 'ready') {
      model.analysisCapability = await permitAnalysis(state);
      if (still()) reviewAnalysis();
      return;
    }
    if (mode === 'analysis-source' && state.analysis?.sourcePreview) {
      model.analysisCapability = await permitAnalysis(state);
      if (still()) useResult(state.analysis?.sourcePreview);
      return;
    }
    if (mode === 'adjust') return inspect(false);
    const ready = state.opened?.status !== 'unavailable' && state.opened ? state.opened : await openSaved(state, false);
    if (!still()) return;
    if (savedStructure(ready) || ready?.status === 'conflict') useResult(ready);
    else await inspect(false);
  }

  return { section, moduleSection, analysisCard, available, sync, show, endAnalysis, reset() {
    clearTimeout(active?.analysis?.timer);
    active = null;
    forgetModal();
  } };
}
