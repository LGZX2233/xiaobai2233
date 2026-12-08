const list = value => Array.isArray(value) ? value : [];
const encode = encodeURIComponent;
const sameVersion = (left, right) => Boolean(left?.digest && right?.digest &&
  ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'].every(key => left[key] === right[key]));
const covered = (data, key) => Boolean(data?.coverage && data.coverage.truncated !== true &&
  !list(data.coverage.truncated).includes(key));
const repeatedTitles = (items, key) => {
  const seen = new Set(), repeated = new Set();
  for (const item of items) {
    if (seen.has(item[key])) repeated.add(item[key]);
    seen.add(item[key]);
  }
  return repeated;
};

const dispositions = {
  open: '安排开放', completed: '安排已结束', abandoned: '已放弃',
  'continue-pinned': '按固定版本继续', 'needs-review': '需要复核',
  'prepare-recheck': '准备复验', 'prepare-attempt': '准备新尝试',
};

function excerpt(value, limit) {
  const text = Array.from(String(value ?? '').trim());
  return text.length > limit ? text.slice(0, limit).join('') + '…' : text.join('');
}

export function renderProjectBrief(data, ui) {
  const { workStep, conversationId, canOpenConversation, canOpenFormal, modules, attention, stale, notice,
    intake, intakeLink, draft, start, suggestStart, signals, relationPreview, canReadExact,
    bound, selected, choicesOpen, scopeOpen, workSourcesOpen, sessions, participations, canReadSessions, canReadParticipations, canOpenGroupSession,
    button, studioButton, escape, readButton, compareButton, workCompareButton } = ui;
  const nav = (label, target) => button(label, 'navigate:' + target, 'text-button');
  const press = (label, action, primary = false) => studioButton(label, action, primary ? 'btn primary' : 'text-button');
  const disclosure = (label, action, id, open, content) => `
    <button type="button" class="text-button" data-action="project-studio:${action}" aria-expanded="${open}" aria-controls="${id}">${label}</button>
    <div id="${id}"${open ? '' : ' hidden'}>${content}</div>`;
  const code = ref => ref?.revision_id ? `<span class="project-brief-revision">${escape(ref.revision_id)}</span>` : '未提供';
  const read = (ref, label, title, key, item = {}) => canReadExact && ref
    ? readButton({ ...item, ref, title }, label, { label: '返回项目', key: 'brief:' + key }) : '';
  const compare = (before, after, beforeRole, afterRole, label, key) => canReadExact && before && after
    ? compareButton({ ref: before }, { ref: after }, beforeRole, afterRole, label, { label: '返回项目', key: 'brief:' + key }) : '';
  const section = (id, title, content, links = '') => `<section class="project-brief-section project-brief-${id}" aria-labelledby="project-brief-${id}">
    <header><h2 id="project-brief-${id}">${title}</h2>${links ? `<div class="project-brief-actions">${links}</div>` : ''}</header>${content}</section>`;
  const architecture = list(data?.documents).find(item => item.kind === 'architecture' && !item.moduleId && item.source === 'project-document') ??
    list(data?.documents).find(item => item.kind === 'architecture' && !item.moduleId && item.source === 'semantic-record');
  const current = data?.requirement?.ref;
  const requirement = data?.requirement;
  const combination = data?.combination?.schema === 'project-combination/1' ? data.combination : null;
  const lock = combination?.lock;
  const works = list(data?.works);
  const openWorks = works.filter(work => work !== selected && work.disposition === 'open');
  const byId = new Map(modules.map(module => [module.id, module]));
  const allModules = new Map(list(data?.businessModules).map(module => [module.id, module]));
  const worksById = new Map(works.map(work => [work.id, work]));
  const sameNames = repeatedTitles(list(data?.businessModules), 'name');
  const sameWorkTitles = repeatedTitles(works, 'title');
  const distinctWorkId = work => work && sameWorkTitles.has(work.title) ? work.id : '';
  function hierarchy(moduleId) {
    const seen = new Set();
    const chain = [];
    let id = moduleId;
    while (id && !seen.has(id) && chain.length < 5) {
      const module = allModules.get(id);
      if (!module) break;
      chain.unshift(module);
      seen.add(id);
      id = module.parentId;
    }
    return { chain, partial: Boolean(id) };
  }
  const modulePath = module => hierarchy(module.id).chain.map(item => item.name).join(' / ');
  const moduleLabel = module => sameNames.has(module.name) ? modulePath(module) : module.name;
  const groupLink = (module, location, label = moduleLabel(module)) =>
    press(label, 'home-group:' + encode(module.id) + ':' + location);
  const identityEvidence = (workId, moduleId) => workId || moduleId ?
    `<details class="project-brief-identity-evidence"><summary>查看标识</summary><dl>
      ${workId ? `<dt>工作</dt><dd><code>${escape(workId)}</code></dd>` : ''}
      ${moduleId ? `<dt>模块</dt><dd><code>${escape(moduleId)}</code></dd>` : ''}
    </dl></details>` : '';
  const basisItem = (kind, label, ref, action) => `<div data-project-basis="${kind}">
    <dt>${label}</dt><dd>${code(ref)}${action}</dd></div>`;
  const basisRead = read(current, '读现行需求', requirement?.title, 'requirement') ||
    (requirement ? nav('读项目需求', 'requirements') : '');

  function workBasis(work) {
    const fixed = work.documentRefs?.projectRequirementRef;
    const created = work.basisRef;
    const key = work.id;
    const distinctCreation = !sameVersion(fixed, created);
    return `<dl class="project-brief-pins">
      ${basisItem('fixed', '工作固定需求', fixed, read(fixed, '读工作固定需求', '', key + ':fixed'))}
      ${distinctCreation ? basisItem('created', '创建工作时的项目需求', created,
        read(created, '读创建时的需求', '', key + ':created')) : ''}
    </dl>${!distinctCreation ? '<p class="project-brief-caption">创建工作时的项目需求与工作固定需求为同一版。</p>' : ''}`;
  }

  function adoptedBasis() {
    if (!combination) return '<p class="project-brief-caption">组合采用记录暂不可读。</p>';
    const legacy = combination.legacyAdoption || combination.state === 'legacy_only';
    const legacyRefs = list(combination.legacyAdoptionRefs);
    const moduleAdoption = legacy ? `<div class="project-brief-adoption-row">
      <span>有模块局部采纳</span>${read(legacyRefs[0], '读模块采用记录', '', 'legacy') ||
        nav('查看模块采用来源', 'project-versions')}</div>` : '';
    if (!lock) return `<div class="project-brief-adoption">${moduleAdoption}<div class="project-brief-adoption-row">
      <span>${combination.coverage?.truncated && !legacy ? '已读范围内未见项目组合锁' : '尚无项目组合锁'}</span>
      ${nav('查看采用与历史', 'project-versions')}</div></div>`;
    const original = lock.basis?.requirementsRef;
    const olderSource = list(lock.staleRefs).length > 0 || (current && original &&
      current.object_type === original.object_type && current.object_id === original.object_id && !sameVersion(current, original));
    return `<div class="project-brief-adoption"><div class="project-brief-adoption-row" data-project-basis="combination">
      <span>已采用组合 ${code(lock.ref)}</span>
      ${read(lock.ref, '读组合锁', '', 'combination') || nav('查看采用依据', 'project-versions')}
      ${read(lock.decisionRef, '读采用决定', '', 'decision')}
      ${original ? `<span>采用时的需求 ${code(original)}</span>${read(original, '读组合的需求依据', '', 'locked-requirement')}` : ''}
    </div>${olderSource ? '<p class="project-brief-caution">部分采用依据已有更新。</p>' : ''}
      ${lock.previousRef ? `<div class="project-brief-adoption-row">${read(lock.previousRef, '读前一份组合锁', '', 'previous-lock') ||
        nav('查看组合锁历史', 'project-versions')}</div>` : ''}
      ${moduleAdoption}</div>`;
  }

  function reviewRows() {
    const impactByTarget = new Map(list(data?.impacts).map(impact => [`${impact.kind}:${impact.id}`, impact]));
    const mismatches = (selected ? [selected, ...openWorks] : openWorks).flatMap(work => {
      const fixed = work.documentRefs?.projectRequirementRef;
      if (!fixed || !current || sameVersion(fixed, current)) return [];
      const module = byId.get(work.moduleId);
      const impact = impactByTarget.get('work:' + work.id);
      const related = impact && sameVersion(impact.basisRef, fixed) && sameVersion(impact.currentBasisRef, current);
      if (related) impactByTarget.delete('work:' + work.id);
      const disposition = related ? impact.decision : null;
      const comparison = canReadExact ? workCompareButton(work, '对照工作输入与现行', {
        key: 'brief:work-diff:' + work.id, label: '返回项目',
      }) : '';
      return [{ kind: 'work-basis', moduleId: work.moduleId, work, title: work.title,
        context: module ? modulePath(module) : '', fixed, current, comparison,
        workId: distinctWorkId(work), reason: related ? impact.reason : '', disposition, hasImpact: related,
        detailAction: related ? press('查看影响记录', 'locate-impact:' + encode(work.id) + ':work') :
          press('查看工作', 'work:' + encode(work.id)) }];
    });
    const impacts = [...impactByTarget.values()].map(item => {
      const module = item.kind === 'module' ? allModules.get(item.id) : null;
      const work = item.kind === 'work' ? worksById.get(item.id) : null;
      const target = module?.name || work?.title || '对象暂不可读';
      const fixed = item.basisRef;
      const head = item.currentBasisRef;
      const sourceModule = module || allModules.get(work?.moduleId);
      return { kind: 'impact', moduleId: sourceModule?.id, title: target,
        workId: distinctWorkId(work), fixed, current: head,
        context: sourceModule ? modulePath(sourceModule) : '',
        basisLabel: module ? '模块固定' : '创建工作时的需求',
        reason: item.reason,
        disposition: item.decision, detailAction: press('查看影响记录', 'locate-impact:' + encode(item.id) + ':' + item.kind),
        comparison: compare(fixed, head, '原依据', '项目现行需求', '对照两份依据', 'impact:' + item.kind + ':' + item.id) };
    });
    const knownActions = new Set(list(data?.impacts).map(item =>
      'project-studio:locate-impact:' + encode(item.id) + ':' + item.kind));
    const extras = list(attention).filter(item => item.action && !knownActions.has(item.action)).map(item =>
      ({ kind: 'linked', ...item, detailAction: button(item.label || '查看记录', item.action, 'text-button') }));
    return [...mismatches, ...impacts, ...extras];
  }

  const review = reviewRows();
  const risk = review.find(item => item.work && item.work === selected);
  const kept = risk?.disposition?.disposition === 'continue-pinned';
  const needsReview = selected?.disposition === 'open' && !kept;
  const riskLabel = kept ? '已决定沿用工作固定版' : needsReview ? '需核对依据' : '记录保留工作固定版';
  const otherReview = review.filter(item => item !== risk);
  const selectedModule = byId.get(selected?.moduleId) ?? byId.get(review.find(item => byId.has(item.moduleId))?.moduleId);
  function modulePreview() {
    const roots = modules.filter(module => !byId.has(module.parentId));
    const focusIds = new Set();
    for (let module = selectedModule; module && !focusIds.has(module.id); module = byId.get(module.parentId)) focusIds.add(module.id);
    const parents = [...focusIds].reverse().map(id => byId.get(id));
    const rows = [...new Map([...parents.slice(-2), ...roots, ...modules].map(module => [module.id, module])).values()].slice(0, 3);
    const names = new Set(rows.map(module => module.id));
    const content = rows.length ? `<ul class="project-brief-module-list">${rows.map(module => {
      const parent = byId.get(module.parentId);
      const nested = parent && names.has(parent.id) && parent.id !== module.id;
      const starred = selectedModule?.id === module.id;
      return `<li${nested ? ' data-nested' : ''}><div><h3>${groupLink(module, 'module-list', module.name)}</h3>
        ${module.responsibility ? `<p>${escape(excerpt(module.responsibility, 120))}</p>` : ''}
        ${parent && (!nested || sameNames.has(module.name)) ? `<p class="project-brief-caption">上级 ${escape(modulePath(parent))}</p>` : ''}
        <div class="project-brief-module-meta">
          ${module.requirementRef ? `<span class="project-brief-caption">固定需求 ${code(module.requirementRef)}</span>` : ''}
          ${starred ? `<span class="project-brief-caption">${selected?.moduleId === module.id ? '所选工作的主责模块' : '涉及本页核对事项'}</span>` : ''}
          ${identityEvidence('', sameNames.has(module.name) ? module.id : '')}
        </div></div>
        ${press('看关系', 'module-relations:' + encode(module.id))}</li>`;
    }).join('')}</ul>` : `<p class="project-brief-caption">${covered(data, 'businessModules') ? '项目尚未登记模块。' : '当前未读到业务模块。'}</p>`;
    return section('modules', '模块与架构', content + relationPreview,
      press('全部模块', 'home-groups-directory') + nav('架构与关系', 'project-relations'));
  }

  function workPath(work) {
    const { chain, partial } = hierarchy(work.moduleId);
    return `<ol class="project-brief-work-path" aria-label="所选工作的位置">
      ${partial ? '<li><span class="project-brief-caption">部分上级未显示</span></li>' : ''}
      ${chain.map((module, index) => `<li><span class="project-brief-caption">${index === chain.length - 1 ? '主责模块' : '上级模块'}</span>
        ${module.archived ? `<span>${escape(module.name)}（已归档）</span>` : groupLink(module, 'work-path', module.name)}</li>`).join('')}
      ${!chain.length ? `<li><span class="project-brief-caption">${work.moduleId ? '主责模块暂不可读' : '工作未归属模块'}</span></li>` : ''}
    </ol>`;
  }

  function sessionList(work) {
    if (!sessions) return '';
    const status = sessions.status;
    const rows = list(sessions.items).map(item => `<li>
      <span>${item.sessionId === conversationId ? '当前会话' : escape(item.sessionId)}</span>
      <div class="project-brief-actions">${canOpenGroupSession(item.sessionId) ?
        press('打开会话', 'brief-open-session:' + encode(work.id) + ':' + encode(item.sessionId)) : ''}
        ${read(item.ref, '读绑定依据', '', 'session:' + item.sessionId)}</div></li>`).join('');
    return `<section class="project-brief-evidence">
      <h3 tabindex="-1" id="project-brief-sessions" data-atlas-focus="brief-sessions">此工作的会话</h3>
      ${rows ? `<ul>${rows}</ul>` : ''}
      ${status === 'available' ? (rows ? '' : '<p class="project-brief-caption">目录未查到登记的会话绑定。</p>') :
        status === 'loading' ? '<p class="project-brief-caption" role="status">正在读取会话绑定。</p>' :
        '<p class="project-brief-caption">会话绑定读取未完成。</p>'}
      ${status === 'available' && sessions.nextCursor ? press('读取更多会话', 'brief-sessions-more:' + encode(work.id)) : ''}
    </section>`;
  }

  function participantList() {
    if (!participations) return '';
    const rows = list(participations.items).map(item => {
      const module = allModules.get(item.module?.id);
      return `<li><div>${module && !module.archived ? groupLink(module, 'participant') : escape(item.module?.title || '模块名称待核对')}
        <span class="project-brief-caption">包已作为集成输入</span></div>
        <div class="project-brief-actions">${read(item.packageRef, '读模块包', '', 'participant-package:' + item.module?.id)}
          ${read(item.candidateRef, '读组合候选', '', 'participant-candidate:' + item.module?.id)}</div></li>`;
    }).join('');
    return `<section class="project-brief-evidence">
      <h3 tabindex="-1" id="project-brief-participations" data-atlas-focus="brief-participations">跨组输入</h3>
      ${rows ? `<ul>${rows}</ul>` : ''}
      <p class="project-brief-caption">${participations.status === 'loading' ? '正在查组合候选涉及的模块。' :
        participations.status === 'denied' ? '跨组输入暂不可读。' :
          participations.status === 'partial' ? '部分候选关联的模块未读到。' :
          rows ? '这里显示已核验的输入来源，完整协作名单待核对。' : '当前候选窗口内未查到可核验的跨组输入。'}</p></section>`;
  }

  function versionChange(item) {
    if (!item.fixed || !item.current) return '';
    return `<dl class="project-brief-version-change">
      <div><dt>${item.basisLabel || '工作固定'}</dt><dd>${code(item.fixed)}</dd></div>
      <div><dt>项目现行</dt><dd>${code(item.current)}</dd></div>
    </dl>`;
  }

  function reviewDisposition(item) {
    return item.disposition ? `<p class="project-brief-disposition">
      ${escape(dispositions[item.disposition.disposition] || '已有处置')}
      ${item.disposition.reason ? ' · ' + escape(excerpt(item.disposition.reason, 90)) : ''}</p>` : '';
  }

  function reviewList(items) {
    return `<ul class="project-brief-review-list">${items.map(item => `<li data-project-review="${item.kind}">
      <div class="project-brief-review-copy"><h3>${escape(item.title)}</h3>
        ${item.context ? `<p class="project-brief-caption">${escape(item.context)}</p>` : ''}
        ${item.detail ? `<p>${escape(item.detail)}</p>` : ''}
        ${item.reason && item.reason !== '当前需求已更新，原依据仍可查。' ? `<p>${escape(excerpt(item.reason, 180))}</p>` : ''}
        ${reviewDisposition(item)}
        ${identityEvidence(item.workId, item.moduleId && sameNames.has(allModules.get(item.moduleId)?.name) ? item.moduleId : '')}
      </div>
      ${versionChange(item)}
      <div class="project-brief-actions">${item.comparison || ''}${item.detailAction || ''}</div>
    </li>`).join('')}</ul>`;
  }

  const currentStep = selected ? workStep(selected) : null;
  function workSources(work) {
    const key = encode(work.id);
    const formal = !stale && canOpenFormal(work) ? press('查看正式执行', 'brief-formal:' + key) : '';
    const conversation = work === bound && canOpenConversation && !stale ?
      press('打开原会话', 'open-bound:' + key + ':' + encode(conversationId)) : '';
    const created = work.basisRef;
    const showCreated = risk && created?.revision_id && !sameVersion(created, risk.fixed);
    const contents = `${workBasis(work)}
      <p class="project-brief-caption project-brief-work-state">
        ${currentStep?.title ? `<span>${escape(currentStep.title)}</span>` : ''}
        ${list(work.boundSessions).length ? `<span>${covered(data, 'project_work_native_binding') ?
          list(work.boundSessions).length + ' 个已绑定会话' : '已查到 ' + list(work.boundSessions).length + ' 个会话绑定'}</span>` : ''}
      </p>
      ${currentStep?.reason && !risk ? `<p class="project-brief-caption">${escape(currentStep.reason)}</p>` : ''}
      ${identityEvidence(distinctWorkId(work), sameNames.has(byId.get(work.moduleId)?.name) ? work.moduleId : '')}
      <div class="project-brief-actions">
        ${formal ? conversation : ''}
        ${canReadSessions && !['available', 'loading'].includes(sessions?.status) ?
          press(sessions ? '重读会话绑定' : '查会话绑定', 'brief-sessions:' + key) : ''}
        ${canReadParticipations && (!participations?.items?.length || participations.status === 'partial') && participations?.status !== 'loading' ?
          press(participations ? '重查跨组输入' : '查跨组输入', 'brief-participations:' + key) : ''}
      </div>${sessionList(work)}${participantList()}`;
    return `<div class="project-brief-work-details">
      ${showCreated || formal || conversation ? `<div class="project-brief-source-line">
        ${showCreated ? `<span class="project-brief-caption">创建时的项目需求 ${escape(created.revision_id)}</span>` : ''}
        ${formal || conversation}
      </div>` : ''}
      ${disclosure('依据与协作', 'brief-toggle-versions:' + key, 'project-brief-work-sources', workSourcesOpen, contents)}
    </div>`;
  }

  const allWork = nav('全部工作', 'conversations');
  const resume = selected ? `<div class="project-brief-work-summary" data-selected-work="${escape(selected.id)}">
    <div class="project-brief-work-focus${risk ? ' project-brief-risk' : ''}"${risk ? ' data-project-review="work-basis"' : ''}>
      <h2 class="project-brief-work-title" tabindex="-1" id="project-brief-work-title" data-atlas-focus="brief-work">${escape(selected.title)}</h2>
      ${workPath(selected)}
      <div class="project-brief-work-decision">
        ${risk ? `<div class="project-brief-version-pair">
          <p class="project-brief-risk-label"${needsReview ? ' data-tone="review"' : ''}>${riskLabel}</p>
          ${versionChange(risk)}
        </div>` : ''}
        <div class="project-brief-actions project-brief-work-primary">
          ${risk?.comparison || ''}
          ${studioButton(selected.disposition === 'open' ? '继续工作' : '查看结果', 'brief-work:' + encode(selected.id), 'btn primary')}
        </div>
      </div>
      ${risk ? `<div class="project-brief-work-note">
        ${kept ? (risk.disposition.reason ? `<p>${escape(excerpt(risk.disposition.reason, 120))}</p>` : '') :
          `<p>${escape(risk.reason && risk.reason !== '当前需求已更新，原依据仍可查。' ?
            excerpt(risk.reason, 120) : '工作仍固定原版需求。')}</p>${reviewDisposition(risk)}`}
        ${risk.hasImpact ? risk.detailAction : ''}
      </div>` : ''}
    </div>${workSources(selected)}</div>` :
    (data ? `<p class="project-brief-caption">${covered(data, 'works') && covered(data, 'project_work_native_binding') ?
      '本会话尚未绑定工作。' : '当前未读到本会话绑定的工作。'}</p>` : '') +
    `<div class="project-brief-actions">${press('查找小组', 'home-groups-directory', !suggestStart && !intake)}</div>`;
  const choices = bound && bound !== selected && !openWorks.includes(bound) ? [bound, ...openWorks] : openWorks;
  const workList = choices.length ? `<div class="project-brief-other-work">${disclosure(
    selected ? '切换工作剖面' : '选择一项工作查看剖面', 'brief-toggle-choices', 'project-brief-work-choices', choicesOpen,
    `<ul>${choices.slice(0, 3).map(work => `<li>${press(work.title, 'brief-select:' + encode(work.id))}
      ${byId.has(work.moduleId) ? `<span>${escape(moduleLabel(byId.get(work.moduleId)))}</span>` : ''}</li>`).join('')}</ul>${allWork}`)}
    </div>` : '';
  const work = `<section class="project-brief-section project-brief-current" aria-labelledby="project-brief-work-title">
    ${selected ? '' : '<header><h2 id="project-brief-work-title">项目工作</h2></header>'}${resume}
    <div class="project-brief-work-navigation">
      ${suggestStart ? `<div class="project-brief-actions">${suggestStart}</div>` : ''}
      ${workList || allWork}
    </div>${start}</section>`;
  const verify = section('review', risk ? '其他需核对' : '需核对', otherReview.length ?
    reviewList(otherReview.slice(0, 3)) + (otherReview.length > 3 ? `<details class="project-brief-review-more">
      <summary>查看其余 ${otherReview.length - 3} 项</summary>${reviewList(otherReview.slice(3))}</details>` : '') :
    `<p class="project-brief-caption">${stale ? '上次读取未见需核对事项。' : `已读范围内暂未发现${risk ? '其他' : ''}需核对事项。`}</p>`,
    nav('版本影响', 'project-impact'));

  const projectSources = requirement ? `<section class="project-brief-sources" aria-labelledby="project-brief-sources">
    <h2 id="project-brief-sources">依据与资料</h2>
    <dl class="project-brief-pins project-brief-source-pins">
      ${basisItem('current', stale ? '上次读取的项目需求' : '现行项目需求', current, basisRead)}
      ${basisItem('architecture', architecture ? '项目架构' : '项目架构暂未读到', architecture?.ref,
        architecture ? read(architecture.ref, '阅读项目架构', architecture.title, 'architecture', architecture) ||
          nav('查看架构资料', 'project-documents') : '')}</dl>
    <div class="project-brief-basis-meta">${adoptedBasis()}
      ${requirement.scope || list(requirement.criteria).length ? `<div class="project-brief-scope"${scopeOpen ? ' data-open' : ''}>${disclosure(
        '范围与完成标准', 'brief-toggle-scope', 'project-brief-scope', scopeOpen,
        `${requirement.scope ? `<h3>本次范围</h3><p>${escape(requirement.scope)}</p>` : ''}
        ${list(requirement.criteria).length ? `<h3>完成标准</h3><ul>${list(requirement.criteria).map(text => `<li>${escape(text)}</li>`).join('')}</ul>` : ''}`)}
        </div>` : ''}
      ${intakeLink ? `<div class="project-brief-actions">${intakeLink}</div>` : ''}</div></section>` :
    lock || combination?.legacyAdoption || combination?.state === 'legacy_only' ? adoptedBasis() : '';
  const goal = requirement ? (requirement.goal || requirement.title || '项目需求') :
    data ? '项目尚未发布需求' : '项目概览';

  return `<div class="project-workbench-page project-brief">
    <header class="studio-page-head project-brief-title"><h1 tabindex="-1">${escape(excerpt(goal, 260))}</h1>
      ${signals ? `<span class="project-brief-caption" role="status">${escape(signals)}</span>` : ''}</header>
    ${notice}
    <div class="project-brief-layout">
      ${intake ? `<section class="project-brief-intake" aria-label="${draft ? '项目需求候选' : '整理项目需求'}">${intake}</section>` : ''}
      ${!requirement && !intake ? intakeLink : ''}
      ${data ? work + projectSources + verify + modulePreview() : ''}
    </div>
  </div>`;
}
