import { encode, escape, exactRef, list, modulePathText, sameRef, truncate, workProofConclusions as proofLabels, workProofCriteria } from './format.js';
import { businessVersion, cleanBusinessTitle } from './vm.js';
import { parseProductDeclaration } from './product-declaration.js';
export { productDeclarationExample } from './product-declaration.js';

const action = value => 'module-ide:ide:' + value;
const nodeKey = (kind, id) => JSON.stringify([kind, id]);
const display = (value, fallback) => cleanBusinessTitle(value, fallback);
const recordAction = ref => action('read-record:' + encode(JSON.stringify(ref)));
const readableRef = (ref, projectId, type) => exactRef(ref, projectId, type) && /^[a-f0-9]{64}$/.test(ref.digest);

const samePin = (left, right) => left == null && right == null || sameRef(left, right);

export function productProgressState(ui) {
  const { data, ctx } = ui;
  const projection = data.projection();
  const projectId = projection?.projectId;
  const canReadRecord = typeof ctx.readRecord === 'function' && projection?.capabilities?.['read-record']?.state !== 'unavailable';
  const requirement = data.requirement()?.ref;
  const requirementRef = readableRef(requirement, projectId, 'business_requirement') ? requirement : null;
  const architecture = data.documents().find(item => item.scope === 'project' && !item.moduleId &&
    item.kind === 'architecture' && item.source === 'project-document' && readableRef(item.ref, projectId, 'project_document'));
  const record = canReadRecord && architecture && data.record?.(architecture.ref);
  const recordAvailable = record?.status === 'available' && record.record?.kind === 'architecture' &&
    record.record.moduleId == null && Object.hasOwn(record.record, 'projectRequirementRef') && typeof record.record.body === 'string';
  const architectureBasis = recordAvailable ? record.record.projectRequirementRef : null;
  const { objects, invalid } = parseProductDeclaration(recordAvailable ? record.record.body : null);
  const currentDeclaration = recordAvailable && samePin(architectureBasis, requirementRef);
  const read = data.readState();
  const truncated = projection?.coverage?.truncated;
  const completeDocuments = Array.isArray(projection?.documents) && truncated !== true && !list(truncated).includes('documents');
  const writable = !read.stale && !read.forbidden && typeof ctx.saveHomeProduct === 'function' &&
    ctx.isWriteScopeCurrent?.() !== false && ui.capability('save-project-document') && canReadRecord &&
    !invalid && (!requirement || requirementRef);
  const canEdit = Boolean(writable && (architecture ? recordAvailable && currentDeclaration : completeDocuments));
  if (record?.status !== 'loading' && ui.state) ui.state.homeProductAuto = objects.length > 0;
  return { projectId, architecture, record, recordAvailable, objects, invalid, requirementRef, architectureBasis, canReadRecord, currentDeclaration,
    canEdit, reviewOldArchitecture: Boolean(writable && architecture && recordAvailable && !currentDeclaration) };
}

export function homeMapShowsProduct(ui, model) {
  const choice = ui.personal?.get?.().homeMapView;
  return choice ? choice === 'progress' : model.objects.length > 0 ||
    model.record?.status === 'loading' && ui.state?.homeProductAuto === true;
}

export function productDraftConflict(draft, model) {
  return !samePin(draft.expectedRef, model.architecture?.ref) || !samePin(draft.expectedRequirementRef, model.requirementRef);
}

function buildProductProgress(data, rows, model) {
  const projection = data.projection();
  const requirement = data.requirement();
  const index = data.moduleIndex();
  const works = data.works();
  const worksById = new Map(works.map(work => [work.id, work]));
  const { projectId, requirementRef, objects, architecture, architectureBasis, currentDeclaration } = model;
  const nodes = new Map();
  const make = (kind, id, title, data = {}) => {
    const key = nodeKey(kind, id);
    const node = { ...data, key, kind, id, title, related: new Set() };
    nodes.set(key, node);
    return node;
  };
  const link = (left, right) => {
    if (!left || !right || left === right) return;
    left.related.add(right.key);
    right.related.add(left.key);
  };
  const outcomeEvidence = (work, outcome) => ({
    outcome,
    work,
    source: list(work.sources).find(item => readableRef(item.ref, projectId, 'project_work_source') && sameRef(item.ref, outcome.sourceRef)),
  });
  const goal = requirement && make('goal', requirementRef?.object_id ?? 'goal',
    display(requirement.title || rows.find(row => row.kind === 'goal')?.text, '项目需求'), {
      description: rows.find(row => row.kind === 'goal')?.text, basis: requirementRef, ref: requirementRef,
      moduleIds: rows.find(row => row.kind === 'goal')?.moduleIds ?? [],
    });
  const acceptanceRows = rows.filter(item => item.kind === 'requirement');
  const proofCriteria = workProofCriteria(requirement);
  const criteria = [
    ...proofCriteria.map(({ id, title }) => ({ id, title, proofEligible: true,
      moduleIds: acceptanceRows.find(row => row.id === id && row.text.trim() === title)?.moduleIds ?? [] })),
    ...acceptanceRows.filter(row => !proofCriteria.some(item => item.id === row.id || item.title === row.text.trim()))
      .map(row => ({ id: row.id, title: row.text, moduleIds: row.moduleIds })),
  ];
  for (const item of criteria) {
    const criterion = make('criterion', item.id, item.title, {
      basis: requirementRef, ref: requirementRef, moduleIds: item.moduleIds, proofEligible: item.proofEligible,
    });
    link(goal, criterion);
  }
  for (const work of works) {
    const outcome = data.workOutcome(work);
    const node = make('work', work.id, display(work.title || work.goal, '未命名工作'), {
      description: work.goal, basis: outcome.version.fixed, ref: work.ref, work,
      moduleIds: work.moduleId ? [work.moduleId] : [], status: outcome.dispositionLabel,
      evidence: list(work.outcomes).map(result => outcomeEvidence(work, result)),
    });
    if (sameRef(node.basis, requirementRef)) link(goal, node);
  }
  for (const object of objects) {
    const evidence = object.evidence.flatMap(({ workId, outcomeId }) => {
      const work = worksById.get(workId);
      const outcome = list(work?.outcomes).find(item => item.id === outcomeId);
      return outcome ? [outcomeEvidence(work, outcome)] : [];
    });
    const missingLinks = object.workIds.some(id => !worksById.has(id)) ||
      object.moduleIds.some(id => !index.byId.has(id)) || evidence.length < object.evidence.length;
    make('object', object.id, object.title, { ...object, objectKind: object.kind, evidence, missingLinks,
      basis: architectureBasis, ref: architecture.ref });
  }
  for (const object of objects) {
    const node = nodes.get(nodeKey('object', object.id));
    if (currentDeclaration) {
      link(goal, node);
      for (const id of object.criterionIds) {
        const criterion = nodes.get(nodeKey('criterion', id));
        if (!criterion) node.missingLinks = true;
        link(node, criterion);
      }
    }
    for (const id of object.workIds) link(node, nodes.get(nodeKey('work', id)));
    for (const item of node.evidence) link(node, nodes.get(nodeKey('work', item.work.id)));
    for (const id of object.dependsOn) {
      const upstream = nodes.get(nodeKey('object', id));
      if (!upstream) node.missingLinks = true;
      link(node, upstream);
    }
  }
  for (const work of works) for (const outcome of list(work.outcomes)) {
    const proof = outcome.proof;
    if (outcome.review !== 'user-confirmed' || !['object', 'criterion'].includes(proof?.targetKind) ||
        !readableRef(proof.requirementRef, projectId, 'business_requirement') ||
        !readableRef(outcome.sourceRef, projectId, 'project_work_source') ||
        !Object.hasOwn(proofLabels, proof.conclusion) || !readableRef(outcome.ref, projectId, 'project_outcome_review')) continue;
    const node = nodes.get(nodeKey(proof.targetKind, proof.targetId));
    if (!node || (node.kind === 'criterion' && !node.proofEligible) ||
        (node.kind === 'object' && !readableRef(proof.architectureRef, projectId, 'project_document'))) continue;
    const evidence = outcomeEvidence(work, outcome);
    const proofCurrent = sameRef(proof.requirementRef, requirementRef) &&
      (node.kind !== 'object' || currentDeclaration && sameRef(proof.architectureRef, architecture?.ref));
    node.evidence ??= [];
    const registered = node.evidence.find(item => item.work.id === work.id && item.outcome.id === outcome.id);
    Object.assign(registered ?? evidence, { proof, proofCurrent });
    if (!registered) node.evidence.push(evidence);
    link(node, nodes.get(nodeKey('work', work.id)));
  }
  const coverage = projection?.coverage?.truncated;
  return { ...model, nodes, goal, index, partial: index.truncated || coverage === true || list(coverage).length > 0 };
}

function acceptance(node) {
  const conclusions = new Set(list(node.evidence).filter(item => item.proofCurrent).map(item => item.proof.conclusion));
  if (conclusions.size > 1) return { label: '结论有分歧', tone: 'pending', description: '请核对本版记录中的各项结论。' };
  const conclusion = conclusions.values().next().value;
  if (conclusion) return { label: proofLabels[conclusion], tone: { verified: 'verified', not_met: 'failed', needs_followup: 'pending' }[conclusion] };
  return { label: '待验证', tone: 'pending', description: '当前未取得本版直接验收依据。' };
}

function linkButton(label, target, data = {}) {
  return `<button type="button" class="desk-text-button" data-action="${escape(target)}"
    ${data.sessionId ? `data-work-id="${escape(data.workId)}" data-module-id="${escape(data.moduleId)}"
       ${Number.isSafeInteger(data.turn) ? `data-source-turn="${data.turn}"` : ''}` : ''}>${escape(label)}</button>`;
}

function productNode(node, selected, spotlight, showId = false) {
  const pressed = selected?.key === node.key;
  const related = selected?.related.has(node.key) || false;
  const verdict = node.kind === 'object' ? acceptance(node) : null;
  return `<li><button type="button" data-product-node="${escape(node.key)}" data-product-related="${related}"
    class="desk-product-node" aria-pressed="${pressed}" aria-controls="desk-product-detail"
    ${spotlight ? `aria-describedby="desk-product-spotlight" data-product-summary="${escape(spotlight.summary)}" data-upstream="${escape(JSON.stringify(spotlight.upstream))}" data-downstream="${escape(JSON.stringify(spotlight.downstream))}"` : ''}
    data-action="${escape(action('home-product:' + encode(node.key)))}">
    <span class="desk-product-node-heading"><strong>${escape(node.title)}</strong>${pressed ? '<span class="desk-product-chosen">当前</span>' : ''}</span>
    ${verdict ? `<small>${escape([node.objectKind, node.status || '状态待核对'].filter(Boolean).join(' · '))}</small>
      <span class="desk-product-node-verdict" data-product-signal="${verdict.tone}">${verdict.label}</span>` : ''}
    ${related ? `<small data-product-relationship>${escape(relationType(selected, node))}</small>` : ''}
    </button>
    ${showId ? `<small class="desk-product-node-id">ID ${escape(node.id)}</small>` : ''}</li>`;
}

const detailLabels = { goal: '项目需求', criterion: '验收项', object: '产品对象', work: '工作' };
const groupLabels = { goal: '项目需求', criterion: '验收项', work: '工作' };
const dependsOn = (node, upstream) => node.kind === 'object' && upstream.kind === 'object' &&
  node.dependsOn.includes(upstream.id);

function relationType(selected, node) {
  if (node.kind === 'goal') return '依据的项目需求';
  if (node.kind === 'criterion') return '关联的验收项';
  if (node.kind === 'work') return selected.kind === 'goal' ? '采用此版本的工作' : '登记的关联工作';
  if (dependsOn(selected, node)) return '依赖对象';
  if (dependsOn(node, selected)) return '依赖此对象';
  return '登记的产品对象';
}

function relatedNode(node, trace = false) {
  return `<button type="button" class="desk-product-relation-link" data-product-node="${escape(node.key)}"
    ${trace ? 'data-product-trace-choice' : ''} aria-controls="desk-product-detail"
    data-action="${escape(action('home-product:' + encode(node.key)))}">${escape(node.title)}</button>`;
}

function relationsOf(node, nodes) {
  const related = [...node.related].map(key => nodes.get(key));
  const upstream = related.filter(item => dependsOn(node, item));
  const downstream = related.filter(item => dependsOn(item, node));
  const associations = related.filter(item => !dependsOn(node, item) && !dependsOn(item, node));
  return { upstream, downstream, associations };
}

const productHint = '悬停或选择产品对象，查看依赖与验收';
function productSpotlight(node, nodes, partial) {
  const { upstream, downstream, associations } = relationsOf(node, nodes);
  const criteria = associations.filter(item => item.kind === 'criterion');
  const verified = criteria.filter(item => acceptance(item).tone === 'verified').length;
  const criterionSummary = criteria.length ? ` · 验收项 ${verified}/${criteria.length} 已通过` : '';
  const scope = partial || node.missingLinks ? ' · 已读范围' : '';
  const summary = `「${node.title}」${scope} · ↙ ${upstream.length} 个上游 · ↗ ${downstream.length} 个下游${criterionSummary}`;
  return { summary, upstream: upstream.map(item => item.key), downstream: downstream.map(item => item.key) };
}

function productRelations(node, nodes) {
  const { upstream, downstream, associations } = relationsOf(node, nodes);
  const column = (items, label, side) => `<div class="desk-product-trace-column" data-product-trace-side="${side}">
    <h5>${label}</h5><ul>${items.map(item => `<li>${relatedNode(item, true)}</li>`).join('')}</ul>
  </div>`;
  const arrow = (side, label) => `<div class="desk-product-trace-arrow" data-product-edge="${side}">
    <span>${label}</span><i aria-hidden="true"><svg viewBox="0 0 100 2" preserveAspectRatio="none"><path pathLength="100" d="M0 1 H100"/></svg></i></div>`;
  return `${upstream.length || downstream.length ? `<section class="desk-product-trace" aria-label="所选对象的依赖关系">
    <h4>对象依赖</h4>
    <div class="desk-product-trace-flow">
      ${upstream.length ? column(upstream, '↙ 上游对象', 'upstream') + arrow('incoming', '所选对象依赖') : ''}
      <div class="desk-product-trace-column">
        <h5>所选对象</h5><strong class="desk-product-trace-center" tabindex="-1" data-product-trace-current>${escape(node.title)}</strong>
      </div>
      ${downstream.length ? arrow('outgoing', '下游对象依赖') + column(downstream, '↗ 下游对象', 'downstream') : ''}
    </div>
  </section>` : ''}
  ${associations.length ? `<ul class="desk-product-associations" aria-label="关联记录">
    ${associations.map(item => `<li><span>${escape(relationType(node, item))}</span>${relatedNode(item)}</li>`).join('')}
  </ul>` : ''}`;
}

function evidenceList(node, projectId, results, canReadRecord) {
  if (!node.evidence?.length) return node.kind === 'work' ? '<p class="desk-home-quiet">当前读取未取得已确认成果。</p>' : '';
  return `<ul class="desk-product-evidence">${node.evidence.map(({ outcome, source, work, proof, proofCurrent }) => {
    const turn = Number.isSafeInteger(source?.endSeq) && !results.stale &&
      list(results.items).find(item => item.sessionId === source.sessionId && item.endSeq === source.endSeq);
    const bound = list(work.boundSessions).some(item => source?.sessionId && item.sessionId === source.sessionId);
    return `<li>
    <strong>${escape(outcome.label || outcome.artifactPath || '文字成果')}</strong>
    ${proof ? `<p class="desk-product-proof" data-proof-current="${proofCurrent}"><strong>${escape(proofLabels[proof.conclusion])}</strong>
      · ${proofCurrent ? '本版验收结论' : '历史结论 · 版本已变化'} · ${escape(businessVersion(proof.requirementRef, proof.requirementRef.revision_id))}${proof.architectureRef ?
        ' / 架构 ' + escape(businessVersion(proof.architectureRef, proof.architectureRef.revision_id)) : ''}</p>
      ${!proofCurrent && proof.targetLabel && proof.targetLabel !== node.title ? `<p>当时核对：${escape(proof.targetLabel)}</p>` : ''}
      <p>${escape(proof.observation)}</p>` : ''}
    ${outcome.note ? `<p>${escape(truncate(outcome.note, 230))}</p>` : ''}
    <span class="desk-home-quiet">${outcome.review === 'user-confirmed' ? '工作成果 · 人工确认' : '工作成果 · 确认状态待核对'}
      ${!source && !readableRef(outcome.sourceRef, projectId, 'project_work_source') ? ' · 原始来源待核对' : ''}</span>
    <div class="desk-product-actions">
      ${canReadRecord && readableRef(outcome.ref, projectId, 'project_outcome_review') ? linkButton('核对成果记录', recordAction(outcome.ref)) : ''}
      ${source?.sessionId ? linkButton('查看来源对话', action('open-conversation:' + encode(source.sessionId)),
        {workId: bound ? work.id : null, moduleId: bound ? work.moduleId : null,
          sessionId: source.sessionId, turn: turn?.turn}) : ''}
      ${canReadRecord && readableRef(outcome.sourceRef, projectId, 'project_work_source') ?
        linkButton('查看来源记录', recordAction(outcome.sourceRef)) : ''}
      ${canReadRecord && proof && !proofCurrent ? linkButton('阅读原需求', recordAction(proof.requirementRef)) +
        (proof.architectureRef ? linkButton('阅读原架构', recordAction(proof.architectureRef)) : '') : ''}
    </div>
  </li>`;
  }).join('')}</ul>`;
}

function renderProductDetails(model, node, results, draft) {
  if (!node) return '';
  const { index, nodes, requirementRef, currentDeclaration, projectId, canReadRecord } = model;
  const modulePaths = node.moduleIds?.map(id => index.byId.has(id) ? modulePathText(index.byId.get(id), index.byId) : null) ?? [];
  const binds = list(node.work?.boundSessions);
  const sessionId = binds.length === 1 ? binds[0]?.sessionId : null;
  const basis = exactRef(node.basis, projectId) ? node.basis : null;
  const verdict = node.kind === 'object' || node.kind === 'criterion' ? acceptance(node) : null;
  const objectActions = model.canEdit && node.kind === 'object' && !draft;
  return `<article class="desk-product-detail" id="desk-product-detail" aria-label="${detailLabels[node.kind]}详情">
    <header class="desk-product-detail-head" tabindex="-1" data-product-detail-focus data-product-detail-key="${escape(node.key)}">
      <div><h3>${escape(node.title)}</h3>${node.objectKind ? `<span class="desk-product-kind">${escape(node.objectKind)}</span>` : ''}</div>
      ${objectActions ? linkButton('更新状态', action('edit-product-status:' + encode(node.id))) : ''}
    </header>
    ${node.description && node.description !== node.title ? `<p>${escape(node.description)}</p>` : ''}
    <dl class="desk-product-decisions">
      ${node.kind === 'object' ? `<div><dt>记录状态</dt><dd>${escape(node.status || '待核对')}</dd></div>` : ''}
      ${node.kind === 'work' ? `<div><dt>工作状态</dt><dd>${escape(node.status)}</dd></div>` : ''}
      ${verdict ? `<div><dt>验收</dt><dd data-product-signal="${verdict.tone}">${verdict.label}${verdict.description ?
        `<small>${verdict.description}</small>` : ''}</dd></div>` : ''}
    </dl>
    ${draft?.mode === 'status' && draft.id === node.id ? renderProductEditor(model, draft, node) : ''}
    ${productRelations(node, nodes)}
    ${node.evidence?.length ? `<section class="desk-product-proof-list"><h4>成果与来源</h4>${evidenceList(node, projectId, results, canReadRecord)}</section>` :
      evidenceList(node, projectId, results, canReadRecord)}
    ${node.missingLinks ? '<p class="desk-home-quiet">部分声明引用在当前读取范围内无法核对。</p>' : ''}
    <dl class="desk-product-facts">
      <div><dt>所据需求</dt><dd>${basis ? escape(businessVersion(basis, basis.revision_id)) : '版本待核对'}
        ${basis && requirementRef && !sameRef(basis, requirementRef) ? ' · 依据旧版，现行要求待复核' : ''}</dd></div>
      <div><dt>负责模块</dt><dd>${escape(modulePaths.filter(Boolean).join('；') || '归属待核对')}
        ${modulePaths.some(path => !path) && modulePaths.some(Boolean) ? ' · 部分模块未读到' : ''}</dd></div>
    </dl>
    ${node.kind === 'object' && !currentDeclaration && node.criterionIds.length ?
      '<p class="desk-home-quiet">声明未钉住这版需求，验收项关联待复核。</p>' : ''}
    <div class="desk-product-actions">
      ${canReadRecord && readableRef(node.ref, projectId) ?
        linkButton(node.kind === 'object' ? '核对声明原文' : '核对固定记录', recordAction(node.ref)) : ''}
      ${node.work ? linkButton('打开工作', action('open-work-details:' + encode(node.work.id))) : ''}
      ${!node.work && list(node.moduleIds).filter(id => index.byId.has(id)).map(id =>
        linkButton('打开 ' + modulePathText(index.byId.get(id), index.byId), action('open-module:' + encode(id)))).join('') || ''}
      ${sessionId ? linkButton('打开绑定对话', action('open-conversation:' + encode(sessionId)),
        {workId: node.work.id, moduleId: node.work.moduleId, sessionId}) : ''}
      ${binds.length > 1 ? linkButton('查看工作中的对话', action('open-work:' + encode(node.work.id) + '~conversations')) : ''}
    </div>
  </article>`;
}

function renderProductEditor(model, draft, node) {
  const create = draft.mode === 'create';
  const changed = productDraftConflict(draft, model);
  const editing = model.canEdit && !draft.submitting;
  const mayRebase = create || Boolean(node);
  const disabled = editing ? '' : ' disabled';
  const input = (name, label, limit, required = false, multiline = false) => {
    const attributes = `name="${name}" data-product-field="${name}" data-ide-focus-key="project-product-${name}"
      data-ide-retain-selection maxlength="${limit}"${required ? ' required' : ''}${disabled}`;
    const value = escape(draft[name]);
    return `<label>${label}${multiline ? `<textarea ${attributes} rows="2">${value}</textarea>` :
      `<input ${attributes} value="${value}">`}</label>`;
  };
  return `<form class="desk-product-editor" data-ide-product-form aria-label="${create ? '登记产品对象' : '更新产品状态'}">
    ${create ? '<h3>登记产品对象</h3>' : node ? '' : '<h3>更新状态 · ' + escape(draft.title) + '</h3>'}
    ${changed && editing ? `<p role="alert" tabindex="-1">架构版本已更新。${node ? ' 当前记录为「' + escape(node.status || '待核对') + '」。' :
      mayRebase ? '' : ' 当前版本中未找到这个对象。'}</p>
      ${mayRebase ? linkButton('按当前版本继续', action('rebase-product-draft')) : ''}` : ''}
    ${!model.canEdit && !draft.submitting ? '<p role="status">当前无法写入，输入内容仍在此工作台。</p>' : ''}
    ${draft.error && !changed ? `<p role="alert" tabindex="-1">${escape(draft.error)}</p>` : ''}
    ${draft.conflict && !changed ? linkButton('重新读取项目', action('refresh')) : ''}
    <div class="desk-product-editor-fields">
      ${create ? input('title', '对象名称', 100, true) + input('kind', '对象类型（可选）', 40) : ''}
      ${input('status', create ? '记录状态（可选）' : '记录状态', 120, !create)}
      ${create ? input('description', '说明（可选）', 480, false, true) : ''}
    </div>
    ${create && model.objects.length ? `<details class="desk-product-editor-deps"${draft.dependsOn.length ? ' open' : ''}>
      <summary>选择依赖对象（可选）</summary>
      <ul>${model.objects.map(object => `<li><label><input type="checkbox" data-product-dependency value="${escape(object.id)}"
        ${draft.dependsOn.includes(object.id) ? ' checked' : ''}${disabled}>${escape(object.title)}</label></li>`).join('')}</ul>
    </details>` : ''}
    <p class="desk-home-quiet">保存会生成项目架构的新版本。${create ? '' : '验收结论由成果核对登记。'}</p>
    <div class="desk-product-actions"><button type="submit" class="desk-text-button" data-home-primary
      ${!editing || changed || draft.conflict ? ' disabled' : ''}>${draft.submitting ? '正在保存…' : '保存'}</button>
      <button type="button" class="desk-text-button" data-action="${action('cancel-product-draft')}" ${draft.submitting ? ' disabled' : ''}>取消</button></div>
  </form>`;
}

function declarationHelp(model, open) {
  return `<details class="desk-product-help" data-home-product-help${open ? ' open' : ''}>
    <summary aria-label="产品进展说明与资料入口" title="查看说明">?</summary><div class="desk-product-help-pop">
    <p>产品对象及其依赖登记在项目架构中。</p>
    <p>在项目资料中编辑架构可插入声明模板，验收结论来自本版的核对记录。</p>
    ${model.architecture && model.canReadRecord ? linkButton('阅读当前架构记录', recordAction(model.architecture.ref)) : ''}
    ${linkButton('打开项目资料', 'navigate:project-documents')}
  </div></details>`;
}

export function renderProductProgress(ui, rows, state = productProgressState(ui)) {
  const model = buildProductProgress(ui.data, rows, state);
  const { nodes, goal, record, architecture, invalid, partial } = model;
  const visible = [...nodes.values()];
  const objects = visible.filter(node => node.kind === 'object');
  const savedSelection = nodes.get(ui.personal?.get?.().homeProductNode);
  const selected = savedSelection ?? objects[0] ?? goal ?? visible[0];
  const spotlights = new Map(objects.map(node => [node.key, productSpotlight(node, nodes, partial)]));
  const pinned = savedSelection && spotlights.get(savedSelection.key);
  const pinnedVerdict = pinned && acceptance(savedSelection);
  const draft = ui.state.homeProductDraft;
  const notice = ui.state.homeProductNotice;
  const orphan = draft?.mode === 'status' && !objects.some(node => node.id === draft.id);
  const editingObject = draft?.mode === 'status' && nodes.get(nodeKey('object', draft.id));
  const noticeText = invalid ? '产品对象区块存在格式问题。可核对架构原文。' :
    record?.status === 'loading' && !objects.length ? '正在读取产品对象的架构依据…' :
      !model.canReadRecord || architecture && !model.recordAvailable ? '项目架构原文暂不可读。' :
        !objects.length ? '当前读取未取得产品对象。' : '';
  const related = Object.entries(groupLabels).map(([kind, label]) => {
    const group = visible.filter(node => node.kind === kind);
    return group.length ? `<section><h4>${label}</h4><ul>${group.map(node => productNode(node, selected, null, kind === 'criterion')).join('')}</ul></section>` : '';
  }).join('');
  const pendingCount = objects.filter(node => acceptance(node).tone === 'pending').length;
  const failedCount = objects.filter(node => acceptance(node).tone === 'failed').length;
  return `<div class="desk-product-progress" data-home-product data-product-pinned="${pinned ? escape(savedSelection.key) : ''}">
    <div class="desk-product-ledger-head"><div>
      ${objects.length ? `<span>${objects.length} 个登记对象</span>` : ''}
      ${pendingCount ? `<span>${pendingCount} 个验收待核</span>` : ''}
      ${failedCount ? `<span>${failedCount} 个未达到验收条件</span>` : ''}
      ${notice ? `<span class="desk-product-notice" role="status">${escape(notice)}</span>` : ''}
    </div><div class="desk-product-ledger-tools">${model.canEdit && !draft ? linkButton('登记产品对象', action('create-product-object')) : ''}
    ${declarationHelp(model, ui.personal?.get?.().homeProductHelpOpen)}</div></div>
    ${objects.length ? `<p class="desk-spotlight-line" id="desk-product-spotlight" data-product-spotlight-line><span>${escape(pinned?.summary ?? productHint)}</span>
      <span${pinnedVerdict ? ` data-product-signal="${pinnedVerdict.tone}"` : ' hidden'}>${pinnedVerdict?.label ?? ''}</span></p>` : ''}
    ${noticeText ? `<p class="desk-home-quiet" role="status">${noticeText}</p>` : ''}
    ${model.reviewOldArchitecture ? '<p class="desk-home-quiet">架构采用了旧版需求。请先到项目资料核对并修订架构。</p>' : ''}
    ${partial ? '<p class="desk-home-quiet">部分记录未载入，当前仅显示已读取的关系。</p>' : ''}
    ${editingObject && editingObject !== selected ? `<button type="button" class="desk-text-button" data-product-node="${escape(editingObject.key)}"
      data-action="${escape(action('home-product:' + encode(editingObject.key)))}">回到「${escape(editingObject.title)}」的状态编辑</button>` : ''}
    ${(draft?.mode === 'create' || orphan && record?.status !== 'loading') ? renderProductEditor(model, draft) : ''}
    ${selected ? `<div class="desk-product-ledger${objects.length ? ' has-objects' : ''}">
      <div class="desk-product-groups" aria-label="产品进展节点">
        ${objects.length ? `<section class="desk-product-object-index"><h3>产品对象</h3><ul>${objects.map(node => productNode(node, selected, spotlights.get(node.key))).join('')}</ul></section>` : ''}
        ${related ? `<details class="desk-product-related-index"${selected.kind !== 'object' ? ' open' : ''}>
          <summary>项目需求、验收项与工作</summary><div>${related}</div></details>` : ''}
      </div>
      ${renderProductDetails(model, selected, ui.data.results(), draft)}
    </div>` : ''}
  </div>`;
}

const boundProductViews = new WeakSet();
export function bindProductSpotlight(view) {
  const line = view?.querySelector('[data-product-spotlight-line]');
  if (!line || boundProductViews.has(view)) return;
  boundProductViews.add(view);
  const objects = new Map([...view.querySelectorAll('[data-product-summary]')].map(button => [
    button.dataset.productNode, { button, inputs: new Set(JSON.parse(button.dataset.upstream)),
      outputs: new Set(JSON.parse(button.dataset.downstream)), verdict: button.querySelector('[data-product-signal]') },
  ]));
  const selected = view.querySelector('.desk-product-node[aria-pressed="true"]')?.dataset.productNode;
  let hovered, focused, previous;
  function update() {
    const key = hovered || focused || view.dataset.productPinned || null;
    if (key === previous) return;
    previous = key;
    const active = objects.get(key);
    for (const [id, { button }] of objects) {
      button.dataset.spotlight = !active ? '' : id === key ? 'self' :
        active.inputs.has(id) ? 'upstream' : active.outputs.has(id) ? 'downstream' : 'dim';
    }
    const selectedObject = objects.get(selected);
    view.dataset.traceSpotlight = !active ? '' : key === selected ? 'all' :
      selectedObject?.inputs.has(key) ? 'upstream' : selectedObject?.outputs.has(key) ? 'downstream' : '';
    const [summary, mark] = line.children;
    summary.textContent = active?.button.dataset.productSummary ?? productHint;
    mark.hidden = !active;
    mark.textContent = active?.verdict.textContent ?? '';
    if (active) mark.dataset.productSignal = active.verdict.dataset.productSignal;
    else delete mark.dataset.productSignal;
    line.title = [summary.textContent, mark.textContent].filter(Boolean).join(' · ');
  }
  function subject(target) {
    const node = target?.closest?.('[data-product-node]');
    return node && view.contains(node) && objects.has(node.dataset.productNode) ? node.dataset.productNode : null;
  }
  view.addEventListener('pointerover', event => { hovered = subject(event.target); update(); });
  view.addEventListener('pointerout', event => { hovered = subject(event.relatedTarget); update(); });
  view.addEventListener('focusin', event => { focused = subject(event.target); hovered = null; update(); });
  view.addEventListener('focusout', event => { focused = subject(event.relatedTarget); update(); });
  update();
}
