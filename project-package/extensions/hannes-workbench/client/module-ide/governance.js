import { escape, encode, exactRef, sameRef, list, modulePathText, formatTime, versionTag, truncate } from './format.js';
import { renderMachineIdCapsule, renderSemanticButton } from './components.js';
import { resolveConversationScene } from './vm.js';
import { governanceSourceDocs as operatorDocs, skillBodyLimit, skillFileId, skillIdPattern, skillMarkdown, suggestedSkillId,
  validGovernanceSource as validSourceFile } from './skill-markdown.js';
import { renderVersionGovernance, readModuleVersionRows, bindVersionGovernance, selectVersionImpact, humanVersion,
  registeredVersionOptions } from './versions.js';

export { readModuleVersionRows };

export const governanceLabels = { versions: '对比新旧版本', skills: '查看技能使用效果', errors: '追查错误与修复' };
const portalDescriptions = {
  versions: '看需求和架构改了什么，哪些工作还在用旧版。',
  skills: '看哪些工作用过技能，评分依据是什么。',
  errors: '查报错原因、修复记录和复验结果。',
};
const issueStates = { error: '回合报错', blocked: '回合受阻', interrupted: '回合中断', aborted: '回合停止', 'max-tokens': '达到回合长度上限' };
const dimensions = { correctness: '正确性', applicability: '适用性', reuse_benefit: '复用收益', maintainability: '可维护性' };
const dispositions = ['仅留作本模块提醒', '记为 Skill 反例', '建议升级为项目全局规范'];
const stateByData = new WeakMap();

export function governanceText(value) {
  return String(value ?? '')
    .replace(/\bbm_[0-9a-z_-]+\b|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b(?:sha256:)?[\da-f]{64}\b/giu, '（查看技术编号）');
}

export const visible = value => escape(governanceText(value));
export const ontologyAction = (kind, moduleId) => 'module-ide:ide:ontology:' + kind + (moduleId ? ':' + encode(moduleId) : '');

function controller(data) {
  const scope = data.scope?.();
  const key = JSON.stringify([scope?.projectId, scope?.storeId]);
  const previous = stateByData.get(data);
  if (previous?.key === key) return previous;
  const next = {
    key, modules: Object.create(null),
    errorArchive: { status: 'idle', items: [], nextCursor: null },
    skillCatalog: { status: 'idle', items: [] },
  };
  stateByData.set(data, next);
  return next;
}

export function governanceGap(fact, code = '暂未同步', reason = '', exit = {}) {
  return '<p class="ide-gov-meta">' + visible(fact + '。' + reason) + '</p>' +
    (exit.action ? controls(exit.actionLabel, exit.action) : '');
}

function controls(label, action, options = {}) {
  return renderSemanticButton({ label: governanceText(label), action, ...options });
}

const workAction = (work, tab = 'overview') => 'module-ide:ide:open-work:' + encode(work.id) + ':' + tab;
const sessionAction = id => 'module-ide:ide:native-session:' + encode(id);
const attemptAction = (work, ref) => ref?.object_id
  ? 'module-ide:ide:locate-attempt:' + encode(work.id) + ':' + encode(ref.object_id)
  : workAction(work, 'execution');

function conversationLink(ui, sessionId, work, turn, label = '打开来源对话') {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const hints = work ? { moduleId: work.moduleId, workId: work.id } : {};
  const scene = ui.personal && ui.data.sessionOf ? resolveConversationScene(ui, sessionId, hints) : null;
  if (scene) return '<button type="button" class="ide-gov-link" data-action="module-ide:ide:open-conversation:' + encode(sessionId) +
    '"' + (scene.moduleId ? ' data-module-id="' + escape(scene.moduleId) + '"' : '') +
    (scene.workId ? ' data-work-id="' + escape(scene.workId) + '"' : '') +
    (Number.isSafeInteger(turn) ? ' data-source-turn="' + turn + '"' : '') + '>' + label + '</button>';
  return ui.ctx?.host?.openSession ? controls(label, sessionAction(sessionId)) : '';
}

function moduleName(data, moduleId) {
  const byId = data.moduleIndex().byId;
  const module = byId.get(moduleId);
  return module ? modulePathText(module, byId) : '';
}

function metrics(items) {
  return '<dl class="ide-gov-metrics">' + items.map(([name, count, note]) => '<div><dt>' + name +
    '</dt><dd><strong>' + (count ?? '待核对') + '</strong>' + (note ? '<small>' + note + '</small>' : '') + '</dd></div>').join('') + '</dl>';
}

function refRow(ref, label) {
  return renderMachineIdCapsule({ ref, label, exact: true });
}

function workForSource(works, source) {
  if (!source?.session_id || !Number.isSafeInteger(source.call_seq) || !Number.isSafeInteger(source.result_seq)) return null;
  const exact = works.filter(work => list(work.sources).some(pin => pin.sessionId === source.session_id &&
    Number.isSafeInteger(pin.startSeq) && Number.isSafeInteger(pin.endSeq) &&
    pin.startSeq <= source.call_seq && pin.endSeq >= source.result_seq));
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const bound = works.filter(work => list(work.boundSessions).some(pin => pin.sessionId === source.session_id));
  return bound.length === 1 ? bound[0] : null;
}

function skillRefOf(use) {
  return use?.skillRef ?? use?.skill_ref ?? use?.result?.skill_ref ?? null;
}

export function readScopedLearning(data, moduleId, workId) {
  const scope = data.scope?.();
  const learning = data.learning?.();
  const page = learning?.page;
  if (!scope || learning?.status !== 'ready') return { status: scope ? learning?.status ?? 'unavailable' : 'unverified', items: [], nextCursor: null };
  if (page?.project_id !== scope.projectId || page?.store_id !== scope.storeId || !Array.isArray(page.experiences)) {
    return { status: 'unverified', items: [], nextCursor: null };
  }
  const works = data.works();
  const items = list(page.experiences).filter(Boolean).flatMap(item => {
    const uses = list(item.uses).filter(Boolean).map(use => ({ ...use, work: workForSource(works, use.result) }));
    const matches = uses.filter(use =>
      (!moduleId || use.work?.moduleId === moduleId) && (!workId || use.work?.id === workId));
    const observations = list(item.observations).map(source => ({ source, work: workForSource(works, source) }))
      .filter(row => (!moduleId || row.work?.moduleId === moduleId) && (!workId || row.work?.id === workId));
    if (moduleId && item.moduleId !== moduleId && !matches.length && !observations.length) return [];
    return [{ ...item, uses: matches, observations }];
  });
  return { status: 'ready', items, nextCursor: page.nextCursor, limited: page.coverage?.truncated === true };
}

export function readFormalSkillUsage(data, moduleId, workId) {
  const scope = data.scope();
  const page = data.workspace()?.formalSkillUsage;
  if (!scope || page?.schema !== 'formal-skill-usage/1' || page.asOf !== scope.asOf ||
      page.projectId !== scope.projectId || page.storeId !== scope.storeId || !Array.isArray(page.items)) {
    return { status: 'unconfigured', items: [] };
  }
  const works = data.works();
  const items = list(page.items).flatMap(item => {
    if (!exactRef(item?.ref, scope.projectId, 'semantic_record')) return [];
    const matched = item.taskId && item.sessionId ? works.filter(work =>
      work.formalBinding?.taskRef?.object_id === item.taskId && work.formalBinding.taskRef.project_id === scope.projectId &&
      [...list(work.sources), ...list(work.boundSessions)].some(source => source.sessionId === item.sessionId)) : [];
    const work = matched.length === 1 ? matched[0] : null;
    if (moduleId && work?.moduleId !== moduleId || workId && work?.id !== workId) return [];
    return [{ ...item, work }];
  });
  return { ...page, items };
}

function section(title, body, id = '') {
  return '<section class="ide-gov-section"' + (id ? ' data-governance-section="' + escape(id) + '"' : '') +
    '><h2>' + escape(title) + '</h2>' + body + '</section>';
}

function technicalSource(value, label) {
  return renderMachineIdCapsule({ id: value, label });
}

function sourceFile(ui, path, label) {
  if ((typeof ui.ctx?.readGovernanceSource !== 'function' && typeof ui.ctx?.openHostFile !== 'function') ||
    !validSourceFile(path)) return '';
  return '<button type="button" class="ide-gov-link" data-governance-source="' + escape(path) + '" title="' +
    escape(path) + '">' + escape(label) + '</button>';
}

function evidenceSource(ui, ref, label) {
  if (typeof ref === 'string') {
    const name = ref.split('/').slice(-2).join('/');
    return sourceFile(ui, ref, '打开' + label + ' · ' + name) || technicalSource(ref, label);
  }
  const projectId = ui.data.scope()?.projectId;
  if (!exactRef(ref, projectId)) return '';
  const readable = typeof ui.ctx?.readRecord === 'function' && /^[a-f0-9]{64}$/u.test(ref.digest);
  return (readable ? controls('阅读' + label, 'module-ide:ide:read-record:' + encode(JSON.stringify(ref))) : '') + refRow(ref, label);
}

function evidenceTime(value) {
  if (value == null) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? '<time datetime="' + date.toISOString() + '">' + escape(formatTime(value)) + '</time>' : '';
}

const noControlLabel = '暂无评分（缺少同条件对照组）';
const dimensionNotes = {
  correctness: '核对方法能否得到验收所需的结果。',
  applicability: '核对适用条件与需要排除的情况。',
  reuse_benefit: '记录耗时、人工步骤或错误数。评分需要至少两组独立的同条件对照。',
  maintainability: '核对维护步骤、依赖变动与更新成本。',
};

function axisView(axis, key, projectId) {
  const reasons = list(axis?.nullReasons ?? axis?.null_reasons);
  const comparisons = list(axis?.comparisons).filter(pair =>
    [pair?.controlRef, pair?.treatmentRef].every(ref => exactRef(ref, projectId) && /^[a-f0-9]{64}$/.test(ref.digest)) &&
    !sameRef(pair.controlRef, pair.treatmentRef) && pair.comparable === true &&
    Number.isFinite(pair.withoutSkill) && Number.isFinite(pair.withSkill) && typeof pair.unit === 'string' && pair.unit.trim());
  const runs = new Set(comparisons.flatMap(pair => [pair.controlRef, pair.treatmentRef])
    .map(reference => JSON.stringify([reference.object_type, reference.object_id])));
  const independent = comparisons.length >= 2 && runs.size === comparisons.length * 2;
  const certified = Number.isSafeInteger(axis?.independent_pairs) && axis.independent_pairs >= 2;
  const noControl = key === 'reuse_benefit' && (reasons.includes('no_control') || !(independent || certified));
  const candidate = axis?.score ?? axis?.highestRecorded;
  const score = !noControl && [0, 1, 2].includes(candidate) ? candidate : null;
  return { noControl, score, comparisons: independent && !noControl ? comparisons : [], reasons };
}

function scoreRadar(scores) {
  const axes = [[0,-1],[1,0],[0,1],[-1,0]];
  const point = (index, score) => [116 + axes[index][0] * score * 21, 59 + axes[index][1] * score * 21];
  const ring = size => axes.map((_, i) => point(i, size).join(',')).join(' ');
  const complete = scores.every(score => score != null);
  const labels = Object.values(dimensions);
  const summary = labels.map((label, i) => label + ' ' + (scores[i] == null ? '待评定' : scores[i] + '/2')).join('，');
  return `<figure class="desk-score-radar" data-skill-radar data-complete="${complete}">
    <svg viewBox="0 0 232 119" role="img" aria-label="${escape(summary)}">
      ${[1,2].map(n => `<polygon class="radar-grid" points="${ring(n)}"/>`).join('')}
      ${axes.map((_, i) => `<path class="radar-axis" d="M116 59 L${point(i,2).join(' ')}"/>`).join('')}
      ${complete ? `<polygon class="radar-area" points="${scores.map((n,i) => point(i,n).join(',')).join(' ')}"/>` : ''}
      ${scores.map((score,i) => score == null ? '' : `<circle class="radar-dot" cx="${point(i,score)[0]}" cy="${point(i,score)[1]}" r="3"/>`).join('')}
      ${[[116,11,'middle'],[170,63,'start'],[116,116,'middle'],[62,63,'end']].map(([x,y,anchor],i) =>
        `<text x="${x}" y="${y}" text-anchor="${anchor}" data-missing="${scores[i] == null}">${labels[i]}</text>`).join('')}
    </svg><figcaption>${complete ? '各维度满分 2 分' : '空缺维度待评定'}</figcaption></figure>`;
}

function timeComparison(pair, index) {
  const before = pair.withoutSkill, after = pair.withSkill;
  const maximum = Math.max(before, after);
  const width = value => maximum ? 100 * (value / maximum) : 0;
  const difference = after - before;
  const change = before > 0 ? Math.sign(difference) * Math.round(100 * Math.abs(difference) / before) : null;
  const delta = Number.isFinite(change) ? (change > 0 ? '+' : change < 0 ? '−' : '') + Math.abs(change) + '%' : '';
  return `<div class="desk-time-pair" data-time-comparison><div class="desk-pair-label">
    <b>对照 ${index + 1}</b>${delta ? `<strong data-trend="${Math.sign(change)}" aria-label="耗时变化 ${delta}">${delta}</strong>` : ''}
    </div>${[[before,'未使用'],[after,'使用后']].map(([value,label]) =>
      `<div class="desk-time-row"><span>${label}</span><i aria-hidden="true"><i style="width:${width(value)}%"></i></i><b>${value} ${escape(pair.unit)}</b></div>`).join('')}</div>`;
}

function evaluations(assessment, ui, featured = false) {
  const projectId = ui.data.scope()?.projectId;
  const views = Object.entries(dimensions).map(([key, label]) => ({key, label, ...axisView(assessment?.[key], key, projectId)}));
  const timings = featured ? views.find(view => view.key === 'reuse_benefit').comparisons.filter(pair =>
    /^(?:分钟|分|秒|毫秒|小时|min|minutes?|seconds?|s|ms|hours?|h)$/i.test(pair.unit.trim()) &&
    pair.withoutSkill >= 0 && pair.withSkill >= 0) : [];
  const charts = featured ? `<div class="desk-score-charts">${scoreRadar(views.map(view => view.score))}
    ${timings.length ? `<section class="desk-time-chart" aria-label="同条件耗时对照"><h3>同条件耗时对照</h3>
      ${timings.map(timeComparison).join('')}</section>` : ''}</div>` : '';
  return charts + '<dl class="ide-gov-dimensions"' + (featured ? ' data-skill-score' : '') + '>' + views.map(({key,label,noControl,score,comparisons,reasons}) => {
    const axis = assessment?.[key];
    const otherComparisons = comparisons.filter(pair => !timings.includes(pair));
    const evidence = list(axis?.evidenceRefs ?? axis?.evidence_refs ?? axis?.evidence);
    const why = axis?.reason ?? axis?.rationale;
    const bounds = key === 'applicability' ?
      [axis?.conditions && '适用：' + axis.conditions, axis?.exclusions && '排除：' + axis.exclusions].filter(Boolean) : [];
    const unknown = reasons.map(reason => ({ not_recorded: '原记录没有填写评分', insufficient_evidence: '证据尚不足',
      insufficient_independence: '独立对照数量不足' })[reason]).filter(Boolean).join('、');
    return '<div data-skill-dimension="' + key + '"' + (noControl ? ' data-skill-benefit="no_control"' :
      key === 'reuse_benefit' && score != null ? ' data-skill-benefit="assessed"' : '') + '><dt>' + label + '</dt><dd>' +
      (score == null ? '<strong class="desk-skill-unrated">' + (noControl ? noControlLabel : '待积累案例后评定') + '</strong>' :
        '<div class="desk-skill-reading"><strong>' + score + '</strong><span>/ 2' + (axis.score == null ? ' · 已登记最高分' : '') + '</span></div>') +
      '<div class="desk-score-notes"><p>' + visible(why ?? (unknown || dimensionNotes[key])) + '</p>' +
      bounds.map(value => '<p>' + visible(value) + '</p>').join('') +
      (otherComparisons.length ? '<ul class="desk-skill-comparisons">' + otherComparisons.map((pair, index) =>
        '<li>对照 ' + (index + 1) + ' · 未使用 ' + visible(pair.withoutSkill) + ' → 使用后 ' + visible(pair.withSkill) +
        ' ' + visible(pair.unit) + '</li>').join('') + '</ul>' : '') +
      (evidence.length || comparisons.length ? '<details class="desk-skill-proof"><summary>查看评估证据</summary>' +
        evidence.map(ref => evidenceSource(ui, ref, '评估证据')).join('') +
        comparisons.map(pair => evidenceSource(ui, pair.controlRef, '未使用技能的记录') + evidenceSource(ui, pair.treatmentRef, '使用技能的记录')).join('') + '</details>' : '') +
      '</div>' + (score == null ? '<span class="desk-skill-rating-empty" aria-hidden="true"></span>' :
        '<meter min="0" max="2" value="' + score + '" aria-label="' + label + '评分">' + score + ' / 2</meter>') + '</dd></div>';
  }).join('') + '</dl>';
}

function skillUse(ui, use) {
  const { result, outcome, work } = use;
  const action = { action_observed: '已核对动作', legacy_observation: '历史观察', declared: '已声明使用',
    evidence_invalid: '动作证据无效' }[use.action_state] ?? '动作证据待核对';
  const checked = ['verified_success', 'verified_failure', 'counterexample'].includes(outcome?.status) &&
    exactRef(outcome.verified_result_ref, ui.data.scope()?.projectId);
  const turn = result?.turn != null ? '第 ' + result.turn + ' 回合' : '使用记录';
  const module = work && moduleName(ui.data, work.moduleId);
  return '<li class="ide-gov-timeline-row"><header><strong>' + visible(work?.title ?? '来源工作待核对') + '</strong>' +
    evidenceTime(use.createdAt ?? use.recorded_at ?? result?.createdAt) + '</header><p>' +
    visible([module, turn].filter(Boolean).join(' · ')) + '</p><p>' + action +
    ' · ' + (checked ? ({ verified_success: '有效 · 独立检查通过', verified_failure: '独立检查未通过', counterexample: '已记录反例' })[outcome.status]
      : '独立检查待核对') + '</p>' +
    (use.note ? '<p>' + visible(use.note) + '</p>' : '') +
    (outcome?.attribution?.reason ? '<p>' + visible(outcome.attribution.reason) + '</p>' : '') +
    (conversationLink(ui, result?.session_id, work, result?.turn) || (work ? controls('查看来源工作', workAction(work)) : '')) +
    '<details class="ide-gov-tech"><summary>查看使用凭证</summary>' +
    [refRow(use.ref, '使用记录'), refRow(skillRefOf(use), '当次 Skill 版本'), refRow(use.experience_ref, '当次经验版本'),
      refRow(use.delivery_ref, '宿主送达回执'), refRow(outcome?.verified_result_ref, '独立检查'),
      technicalSource(result?.digest, '动作摘要'), technicalSource(outcome?.evidence_digest, '检查证据摘要')].join('') +
    (use.assessment ? evaluations(use.assessment, ui) : '') + '</details></li>';
}

function renderFormalUsage(ui, moduleId, read, observation) {
  if (read.status !== 'available') return governanceGap('正式 Skill 的宿主使用记录待核对',
    '当前环境暂未开启此能力', read.status === 'unavailable' ? '配置的账本、项目、Store 或精确来源无法核对。' :
      '部署需配置受信生命周期账本和精确会话映射。', {
      action: 'module-ide:ide:legacy:capabilities', actionLabel: '核对连接',
    }) + sourceFile(ui, operatorDocs.skills, '查阅受信 Skill 观察与办理入口');
  if (!read.items.length) return governanceGap('当前范围未读到宿主记录的技能使用情况',
    read.truncated ? '部分读取' : '未登记', read.truncated ? '只读到部分宿主记录。' : '可按项目或模块核对使用记录。');
  const stage = { start: '开始采用', finish: '使用结算', correction: '补充纠正', tool_result: '宿主工具回执' };
  const outcome = { completed: '完成', succeeded: '成功', failed: '失败', partial: '部分完成', cancelled: '已取消', unknown: '未知' };
  return '<p class="ide-gov-meta">评分来自已核对的机器观察。独立评估需复核证据指向，正式资格另行人审。</p>' +
    '<ol class="ide-gov-timeline">' + read.items.map((record, index) => {
      const selected = sameRef(observation?.ref, record.ref);
      return '<li class="ide-gov-timeline-row"><details data-ide-skill-record="' + escape(record.ref.object_id) +
      '" data-record-revision="' + escape(record.ref.revision_id) + '"' + (selected && observation.recordOpen ? ' open' : '') + '>' +
      '<summary' + (selected ? ' data-ide-skill-target' : '') + '>' +
      '<strong>' + visible(record.skillId) + ' · ' + visible(record.version) + '</strong><span>' +
      visible(stage[record.stage] ?? '历史观察') + ' · 来源序号 ' + visible(record.journalSeq) + '</span></summary>' +
      (record.tool ? '<p>工具回执 · ' + visible(record.tool.name) + ' · ' +
        ({ returned: '已返回', tool_error: '工具报错' }[record.tool.status] ?? '结果待核对') + '</p>' : '') +
      (record.outcome ? '<p>结算 ' + (outcome[record.outcome] ?? '待核对') + '</p>' : '') +
      (record.rationale ? '<p>采用理由 · ' + visible(record.rationale) + '</p>' : '') +
      (record.summary ? '<p>结果 · ' + visible(record.summary) + '</p>' : '') +
      (record.correctionReason ? '<p>更正理由 · ' + visible(record.correctionReason) + '</p>' : '') +
      (record.methodDigest ? evaluations(record.assessment, ui) : governanceGap('历史观察缺少当时的 Skill 正文', '暂未同步', '需要核对当次方法的正文摘要。')) +
       (conversationLink(ui, record.sessionId, record.work) || (record.work ? controls('查看关联工作', workAction(record.work, 'execution')) : '')) +
      refRow(record.ref, '精确观察记录') + technicalSource(record.methodDigest, '当次方法正文摘要') +
      list(record.sourceRefs).map(ref => refRow(ref, '原始宿主观察')).join('') +
      (moduleId && record.methodDigest ? '<button type="button" class="ide-gov-link" data-governance-formal-skill="' +
        index + '">准备提炼 / 晋升材料</button>' : '') + '</details></li>';
    }).join('') + '</ol>' +
    (read.truncated ? governanceGap('当前只显示有权核对的观察窗口', '部分读取', '核对原始账本、来源和其他授权会话。') : '');
}

function preparedDraft(ui, model, kind, moduleId) {
  const draft = model.draft;
  if (!draft || draft.kind !== kind || draft.moduleId !== moduleId) return '';
  return section('可复制的草稿', '<div class="ide-gov-decision"><p class="ide-gov-meta">草稿 · 尚未提交。可编辑后复制给人工复核。</p>' +
    '<label>' + escape(draft.title) + '<textarea data-governance-draft rows="8">' + escape(draft.body) + '</textarea></label>' +
    '<div class="ide-gov-actions"><button type="button" class="ide-gov-link" data-governance-draft-copy>复制材料</button>' +
    (draft.work ? controls('返回相关工作', workAction(draft.work)) : '') +
    conversationLink(ui, draft.sessionId, draft.work, draft.turn) +
    (draft.ruleProposal ? nativeRulesEntry(ui) : '') +
    '<button type="button" class="ide-gov-link" data-governance-draft-close>收起材料</button></div></div>');
}

function draftRef(label, ref) {
  return ref ? label + '：' + JSON.stringify(ref) : label + '：待核对';
}

function draftSkill(model, moduleId, item, marking = false) {
  const use = item.uses?.find(row => row.work) ?? item.uses?.[0];
  const note = marking ? 'Skill 使用注意事项' : 'Skill 复核或更新建议';
  const version = list(item.versions).find(record => item.version === record.version);
  const score = item.assessment ?? use?.assessment ?? version?.assessment;
  model.draft = {
    kind: 'skills', moduleId, title: note, work: use?.work ?? null, sessionId: use?.result?.session_id ?? null,
    turn: use?.result?.turn,
    body: [note, '', '材料状态：供人工复核的草稿。', '标题：' + (item.title ?? item.id ?? '待核对'),
      '当前范围：' + (moduleId ? '当前模块' : item.scope ?? '项目'), '拟适用范围与排除项：',
      item.version ? '登记版本：' + item.version : draftRef('经验版本', item.ref),
      item.verifiedSource ? '当次方法正文摘要：' + item.verifiedSource.methodDigest : null,
      ...list(item.verifiedSource?.sourceRefs).map(ref => draftRef('原始宿主观察', ref)),
      item.summary ? '原记录摘要：' + item.summary : null, item.source ? '正文来源：' + item.source : null,
      ...(use ? [draftRef('实际使用记录', use.ref), draftRef('使用的 Skill', skillRefOf(use)),
        draftRef('独立检查', use.outcome?.verified_result_ref), '使用动作状态：' + (use.action_state ?? '待核对')] : []),
      ...Object.entries(dimensions).map(([key, label]) => {
        const axis = score?.[key];
        const { noControl, score: value } = axisView(axis, key, item.ref?.project_id ?? use?.ref?.project_id);
        return label + '：' + (noControl ? noControlLabel : value == null ? '暂无评分' :
          (axis.score == null ? '已登记最高 ' : '') + value + (axis.reason ?? axis.rationale ? ' · ' + (axis.reason ?? axis.rationale) : ''));
      }),
      ...list(version?.reviewRefs).map(path => '原评估记录：' + path),
      ...list(version?.evidenceRefs).map(path => '原证据：' + path),
      '', marking ? '使用时应留意：' : '建议修改内容与依据：', '人工复核结论：待登记',
      '办理入口：受信 Skill Workflow。试用采用经 review → adopt；正式资格经 propose-decision → decide → read-decision。',
      '来源核验与人审由宿主注入。目录与发现入口的生效另行核对。',
    ].filter(line => line != null).join('\n'),
  };
}

function catalogEntries(catalog, moduleId) {
  return list(catalog.items).filter(item => item && (moduleId ? item.scope === 'module' && item.moduleId === moduleId :
    ['project', 'shared', 'framework', 'global', 'module'].includes(item.scope)));
}

function learningSelections(learning, moduleId) {
  return learning.items.filter(item => !moduleId || item.moduleId === moduleId || item.uses.some(use => use.work) ||
    item.observations.some(row => row.work));
}

const skillScopes = { global: '全局共享', shared: '全局共享', framework: '框架全局', project: '项目通用', module: '模块专有' };

function skillEvidence(ui, skill, learning, formal) {
  const projectId = ui.data.scope()?.projectId;
  const matching = list(skill.versions).filter(item => item?.version === skill.version &&
    (!Object.hasOwn(skill, 'digest') || Boolean(skill.digest) && item.digest === skill.digest) &&
    (!skill.ref || sameRef(item.ref, skill.ref)));
  const version = matching.length === 1 ? matching[0] : null;
  const uses = learning.items.flatMap(item => list(item.uses)).filter(use => {
    const ref = skillRefOf(use);
    if (!exactRef(ref, projectId, 'skill') || ref.object_id !== skill.id) return false;
    return exactRef(version?.ref, projectId) ? sameRef(ref, version.ref) :
      Boolean(version?.digest && ref.digest === version.digest);
  });
  const observed = formal.items.filter(use => use.work?.moduleId && use.stage === 'tool_result' &&
    use.tool?.status === 'returned' && use.skillId === skill.id && use.version === skill.version &&
    version?.digest && use.methodDigest === version.digest);
  return { version, uses, observed };
}

function skillRoster(ui, moduleId, model, learning, formal) {
  const entries = catalogEntries(model.skillCatalog, null).flatMap((item, index) => {
    const { version, uses, observed } = skillEvidence(ui, item, learning, formal);
    const justSaved = model.savedSkill?.moduleId === moduleId && model.savedSkill?.id === item.id;
    if (moduleId && !justSaved && item.moduleId !== moduleId && !uses.some(use => use.work?.moduleId === moduleId) &&
      !observed.some(use => use.work?.moduleId === moduleId)) return [];
    return [{ key: 'catalog:' + item.id, id: item.id, item, index, version, uses, observed, assessment: version?.assessment }];
  });
  return [...entries, ...learningSelections(learning, moduleId).map((item, index) => ({
    key: 'experience:' + (item.ref?.object_id ?? index), id: item.ref?.object_id ?? 'experience-' + index,
    item, index, uses: item.uses, observed: [], assessment: item.assessment ?? item.uses.find(use => use.assessment)?.assessment,
  }))];
}

function reuseModules(entry) {
  return new Set([
    ...entry.uses.filter(use => use.action_state === 'action_observed'),
    ...entry.observed,
  ].map(use => use.work?.moduleId).filter(Boolean));
}

function skillTotals(ui, roster, model, learning, formal) {
  const projectId = ui.data.scope()?.projectId;
  const catalog = roster.filter(entry => entry.key.startsWith('catalog:'));
  const knownCatalog = model.skillCatalog.status === 'ready';
  const canCountReuse = knownCatalog && (learning.status === 'ready' || formal.status === 'available');
  const crossModule = new Set();
  for (const entry of catalog) {
    if (reuseModules(entry).size < 2) continue;
    for (const use of [...entry.uses.filter(use => use.action_state === 'action_observed'), ...entry.observed]) {
      if (use.work?.moduleId && exactRef(use.ref, projectId)) {
        crossModule.add(JSON.stringify([use.ref.object_type, use.ref.object_id, use.ref.revision_id, use.ref.digest]));
      }
    }
  }
  const recommended = catalog.filter(entry => entry.version?.validationStatus === 'scope_supported' &&
    entry.version.status === 'active' && entry.version.decisionRef &&
    Object.keys(dimensions).every(key => axisView(entry.assessment?.[key], key, projectId).score === 2));
  const needsReview = catalog.filter(entry => entry.item.status === 'review_required' ||
    entry.uses.some(use => use.outcome?.status === 'counterexample' && exactRef(use.outcome.verified_result_ref, projectId)));
  return {
    catalog: knownCatalog ? catalog.length : null,
    reuse: canCountReuse ? crossModule.size : null,
    recommended: knownCatalog ? recommended.length : null,
    review: knownCatalog ? needsReview.length : null,
  };
}

function skillCatalogStatus(catalog, ui) {
  switch (catalog.status) {
    case 'ready': return '';
    case 'denied': return '当前会话没有读取技能目录的权限。';
    case 'loading': return '正在读取技能目录…';
    case 'unavailable': return catalog.reason || '当前连接的技能目录暂不可读。';
    case 'error': return '技能目录读取失败，可在技能页重新读取。';
    default: return ui.ctx?.readSkillCatalog ? '技能目录待核对。' : '当前连接未接入技能目录。';
  }
}

function skillUsageCoverage(learning, formal) {
  if (learning.status === 'loading') return '正在读取项目经验中的使用记录…';
  if (learning.status === 'idle' && formal.status !== 'available') return '项目经验中的使用记录待读取。';
  if (learning.status !== 'ready' && formal.status !== 'available') return '技能使用记录暂不可读。';
  if (learning.limited || learning.nextCursor || formal.truncated) return '只读到部分使用记录。';
  if (formal.status !== 'available') return '使用记录仅来自本页项目经验。';
  if (learning.status !== 'ready') return '使用记录仅来自宿主，项目经验暂不可读。';
  return '';
}

function skillRosterItem(ui, entry, selected) {
  const { key, id, item, assessment } = entry;
  const modules = ui.data.moduleIndex().byId;
  const names = [...reuseModules(entry)].filter(id => modules.has(id)).map(id => modulePathText(modules.get(id), modules));
  const scope = skillScopes[item.scope] ?? (item.moduleId ? '模块专有' : '项目通用');
  const state = axisView(assessment?.reuse_benefit, 'reuse_benefit', ui.data.scope()?.projectId);
  return `<button type="button" class="desk-skill-identity" data-skill-select="${escape(id)}" data-skill-key="${escape(key)}" aria-pressed="${selected}">
    <strong>${visible(item.title ?? '已登记经验')}</strong>
    <span class="desk-skill-metadata">${visible(item.version ?? versionTag(item.ref))} · ${scope}${item.status === 'draft' ? ' · 草稿' : ''}</span>
    <span class="desk-skill-reuse">${names.length ? names.map(name => `<span>${visible(name)}</span>`).join('') : '<small>暂无已证实复用的模块</small>'}</span>
    ${assessment ? `<small data-skill-roster-benefit="${state.noControl ? 'no_control' : 'observed'}">${state.noControl ? noControlLabel : state.score != null ? '已登记复用净收益评分' : '复用净收益待核对'}</small>` : ''}
  </button>`;
}

function funnel(ui, entry) {
  const projectId = ui.data.scope()?.projectId;
  const uses = entry.uses.filter(use => exactRef(use.ref, projectId) && !use.work?.archived);
  const deliveries = new Set(uses.filter(use => exactRef(use.delivery_ref, projectId)).map(use => JSON.stringify(use.delivery_ref)));
  const declarations = uses.filter(use => use.action_state === 'declared' || use.declaration_ref && exactRef(use.declaration_ref, projectId));
  const observed = uses.filter(use => use.action_state === 'action_observed');
  const checked = observed.filter(use => ['verified_success', 'verified_failure', 'counterexample'].includes(use.outcome?.status) &&
    exactRef(use.outcome?.verified_result_ref, projectId));
  const checksPassed = checked.filter(use => use.outcome.status === 'verified_success').length;
  const counterexamples = checked.filter(use => use.outcome.status === 'counterexample').length;
  const failed = checked.length - checksPassed - counterexamples;
  const stages = [
    ['已下发给模型', deliveries.size, '有下发记录'],
    ['模型声明使用', declarations.length, '有使用声明'],
    ['真实操作核实', observed.length + entry.observed.length, '有实际操作证据'],
    ['独立检查验收', checked.length, checked.length ? checksPassed + ' 通过 · ' + failed + ' 未通过 · ' + counterexamples + ' 反例' : '暂无检查结果'],
  ];
  return '<ol class="desk-skill-funnel" aria-label="使用证据统计">' + stages.map(([label, value, detail]) =>
    '<li><span>' + label + '</span><strong>' +
    String(value) + '</strong><small>' + detail + '</small></li>').join('') + '</ol>';
}

function skillDetails(ui, entry) {
  const { item, version } = entry;
  const catalog = entry.key.startsWith('catalog:');
  const button = catalog ? 'data-governance-skill-publish' : 'data-governance-skill-promote';
  const previous = list(item.versions).filter(row => row !== version);
  const proofs = version ? [technicalSource(version.digest, '正文摘要'), evidenceSource(ui, version.decisionRef, '复核决定'),
    ...list(version.reviewRefs).map(ref => evidenceSource(ui, ref, '原评估记录')),
    ...list(version.evidenceRefs).map(ref => evidenceSource(ui, ref, '原证据'))].join('') : '';
  const summary = item.summary || item.description;
  return (summary ? '<p class="ide-gov-meta">' + visible(summary) + '</p>' : '') +
    '<div class="ide-gov-actions">' +
    '<button type="button" class="ide-gov-link ide-gov-primary" ' + button + '="' + entry.index + '">生成复核或更新建议单</button>' +
    '<button type="button" class="ide-gov-link" ' + button + '="' + entry.index + '" data-governance-skill-note>标记注意事项</button>' +
    (catalog ? sourceFile(ui, item.source, '打开工作区技能正文') : '') + '</div>' +
    (list(item.observations).length ? '<details class="desk-skill-proof"><summary>查看原对话观察</summary><ul class="ide-gov-list">' +
      item.observations.map(({ source, work }) => '<li>第 ' + visible(source.turn ?? '未记录') + ' 回合观察 ' +
        (work ? controls('回到来源工作', workAction(work)) : '') +
        conversationLink(ui, source.session_id, work, source.turn) +
        technicalSource(source.digest, '观察摘要') + '</li>').join('') + '</ul></details>' : '') +
    (proofs ? '<details class="desk-skill-proof"><summary>查看当前版本来源</summary>' + proofs + '</details>' : '') +
    (previous.length ? '<details class="desk-skill-proof"><summary>查看历史版本评估</summary>' + previous.map(row =>
      '<h3>' + visible(row.version) + '</h3>' + evaluations(row.assessment, ui)).join('') + '</details>' : '') +
    (catalog ? technicalSource(item.source, 'Skill 源文件') : refRow(item.ref, '项目经验版本'));
}

function skillReuseList(ui, entry, learning, formal) {
  const items = entry.uses.map(use => skillUse(ui, use)).join('') + entry.observed.map(use =>
    '<li class="ide-gov-timeline-row"><strong>' + visible(use.work?.title ?? '来源工作待核对') +
    '</strong><p>' + visible(moduleName(ui.data, use.work?.moduleId)) + ' · 宿主已核对使用</p>' +
    conversationLink(ui, use.sessionId, use.work) + refRow(use.ref, '精确观察记录') + '</li>').join('');
  return items ? '<ol class="ide-gov-timeline">' + items + '</ol>' :
    '<p class="ide-gov-meta">' + (learning.status === 'ready' || formal.status === 'available'
      ? '本次读到的记录中没有这项技能的使用证据。' : '技能使用记录暂不可读。') + '</p>';
}

function skillImportPreview({skillId, filename, content}) {
  const id = skillId.trim() || suggestedSkillId(skillMarkdown(content.slice(0, skillBodyLimit)).name, skillFileId(filename));
  if (skillIdPattern.test(id)) return '将保存为 ' + id + ' / SKILL.md';
  return id ? '技能编号仅允许小写字母、数字和连字符。' : '选择文件、粘贴正文或填写技能编号后可预览。';
}

function skillTools(ui, model) {
  const create = typeof ui.ctx?.createSkill === 'function';
  const importSkill = typeof ui.ctx?.importSkill === 'function';
  const editor = model.skillEditor;
  const status = model.skillNotice ? '<p role="status" class="ide-gov-meta">' + escape(model.skillNotice) + '</p>' : '';
  if (model.skillCatalog.writable === false || !create && !importSkill) return status;
  const actions = '<div class="ide-gov-actions desk-skill-tools">' +
    (create ? '<button type="button" class="ide-gov-link ide-gov-primary" data-skill-create-open>+ 新建技能</button>' : '') +
    (importSkill ? '<button type="button" class="ide-gov-link" data-skill-import-open>导入技能</button>' : '') + '</div>';
  if (!editor || !(editor.operation === 'create' ? create : importSkill)) return actions + status;
  const { values, busy, error, operation } = editor;
  const creating = operation === 'create';
  const discovered = list(model.skillCatalog.discovered).filter(item => !item.alreadyRegistered && validSourceFile(item.source));
  const candidates = creating || !discovered.length ? '' : '<h4>工作区发现 · 未登记</h4><ul class="desk-skill-discovered">' +
    discovered.map(item => '<li><div><strong>' + escape(item.name) + '</strong><small>' + escape(item.source) + '</small>' +
      (item.description ? '<p>' + escape(item.description) + '</p>' : '') + '</div><div class="ide-gov-actions">' +
      sourceFile(ui, item.source, '打开技能正文') +
      '<button type="button" class="ide-gov-link" data-skill-import-discovered="' + escape(item.source) + '">一键导入</button></div></li>').join('') + '</ul>';
  const fields = creating ? `<div class="desk-skill-editor-grid">
    <label>技能编号<input name="skillId" maxlength="64" placeholder="例如 release-check" value="${escape(values.skillId)}" required></label>
    <label>简短别名（可选）<input name="discoveryName" maxlength="64" value="${escape(values.discoveryName)}"></label></div>
    <label>适用说明<textarea name="description" maxlength="600" rows="2" required>${escape(values.description)}</textarea></label>
    <label>技能正文（Markdown）<textarea name="body" rows="8" required>${escape(values.body)}</textarea></label>`
    : `${candidates}<label>选择本地文件<input type="file" accept=".md,.txt" data-skill-import-file>
      <small data-skill-import-filename>${escape(values.filename)}</small></label>
    <label>粘贴 SKILL.md 内容<textarea name="content" rows="6">${escape(values.content)}</textarea></label>
    <label>技能编号覆盖<input name="skillId" maxlength="64" value="${escape(values.skillId)}"></label>
    <p class="ide-gov-meta" role="status" data-skill-import-preview>${escape(skillImportPreview(values))}</p>`;
  return actions + `<form class="desk-skill-editor" data-skill-editor="${operation}">
    <h3 tabindex="-1">${creating ? '新建技能' : '导入技能'}</h3>
    <fieldset${busy ? ' disabled' : ''}>${fields}
      <label class="desk-skill-sync"><input type="checkbox" name="syncAgentsDiscovery"${values.syncAgentsDiscovery ? ' checked' : ''}>
        同时同步到 .agents/skills/ 供代理发现</label>
      <div class="ide-gov-actions">
        <button type="submit" class="ide-gov-link ide-gov-primary">${busy ? '正在保存…' : creating ? '创建并保存' : '确认导入'}</button>
        <button type="button" class="ide-gov-link" data-skill-editor-cancel>取消</button>
      </div>
    </fieldset><p class="desk-skill-error" role="alert"${error ? '' : ' hidden'}>${escape(error || '')}</p>
  </form>`;
}

function renderSkills(ui, moduleId = null, model) {
  const learning = readScopedLearning(ui.data, moduleId);
  const formal = readFormalSkillUsage(ui.data, moduleId);
  const observation = formal.status === 'available' && formal.items.some(item => sameRef(ui.skillObservation?.ref, item.ref))
    ? ui.skillObservation : null;
  const roster = skillRoster(ui, moduleId, model, learning, formal);
  const selected = roster.find(entry => entry.key === model.skillSelection?.get(moduleId)) ?? roster[0];
  const pending = model.skillCatalog.status === 'loading' || learning.status === 'loading' ||
    model.skillCatalog.status === 'idle' && typeof ui.ctx?.readSkillCatalog === 'function';
  const loading = '<p role="status" class="ide-gov-meta">正在读取技能目录与使用记录…</p>';
  const catalogStatus = skillCatalogStatus(model.skillCatalog, ui);
  const empty = '<p class="ide-gov-meta">' + visible(catalogStatus || '当前范围的目录里未读到技能。') + '</p>';
  const more = learning.nextCursor && ui.ctx?.loadLearning ? '<button type="button" class="ide-gov-link" data-governance-learning-more>查看下一页使用记录</button>' : '';
  const retry = model.skillCatalog.status === 'error' ?
    '<button type="button" class="ide-gov-link" data-skill-catalog-retry>重新读取技能目录</button>' : '';
  const totals = skillTotals(ui, roster, model, learning, formal);
  const coverage = skillUsageCoverage(learning, formal);
  const showMetrics = (!moduleId && totals.reuse > 0) || totals.recommended > 0 || totals.review > 0;
  const counts = showMetrics ? metrics([
    ['目录中的技能', totals.catalog, '本次读到'],
    ...(!moduleId ? [['跨模块复用记录', totals.reuse, '本次读到的使用证据']] : []),
    ['四项均有满分记录', totals.recommended, '仅计已通过人工复核的技能版本'],
    ['需要复核的技能', totals.review, '待复核或发现反例'],
  ]) : '';
  const catalogLine = catalogStatus || (!showMetrics && totals.catalog ? '本次读到 ' + totals.catalog + ' 项技能。' : '');
  return counts + '<div class="desk-skill-layout"><div class="ide-gov-index">' +
    section('技能与项目经验', skillTools(ui, model) + (roster.length ? (catalogLine ? '<p class="ide-gov-meta">' + visible(catalogLine) + '</p>' : '') + '<div class="desk-skill-roster">' +
      roster.map(entry => skillRosterItem(ui, entry, entry === selected)).join('') + '</div>' : pending ? loading : empty) +
      (coverage ? '<p class="ide-gov-meta">' + visible(coverage) + '</p>' : '') + more + retry) +
    (selected ? section('复核与来源', skillDetails(ui, selected)) + preparedDraft(ui, model, 'skills', moduleId) : '') +
    '</div><div class="ide-gov-inspector">' + (selected ?
      section('四维评分', '<p class="desk-score-subject">' + visible(selected.item.title ?? '已登记经验') + '</p>' +
        evaluations(selected.assessment, ui, true)) +
      section('使用过这项技能的工作', skillReuseList(ui, selected, learning, formal) +
        (learning.status === 'ready' || formal.status === 'available' ? '<details class="ide-gov-tech"><summary>查看本次读到的使用证据统计</summary>' +
          funnel(ui, selected) + '</details>' : ''), 'skill-uses') : '') +
    '<details class="ide-gov-tech" data-ide-skill-observations' + (observation?.listOpen ? ' open' : '') +
    '><summary>查看正式 Skill 使用与四维观察</summary>' +
    renderFormalUsage(ui, moduleId, formal, observation) + sourceFile(ui, operatorDocs.skills, '查看人工复核与晋升流程') +
    '</details></div></div>';
}

function linkedTurn(works, item) {
  const exact = works.filter(work => list(work.sources).some(source => source.sessionId === item.sessionId && source.endSeq === item.endSeq));
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const bound = works.filter(work => list(work.boundSessions).some(source => source.sessionId === item.sessionId));
  return bound.length === 1 ? bound[0] : null;
}

export function readScopedIssues(data, moduleId, workId) {
  const page = data.results?.() ?? { status: 'unavailable' };
  if (page.stale || page.status !== 'available') return { ...page, items: [] };
  const initial = data.workspace()?.hostResults;
  if (!Array.isArray(page.items) || !page.older && initial && !Array.isArray(initial.items)) {
    return { ...page, status: 'unverified', items: [] };
  }
  const works = data.works();
  const items = list(page.items).flatMap(item => {
    if (!item || !Object.hasOwn(issueStates, item.hostState)) return [];
    const work = linkedTurn(works, item);
    if ((moduleId && work?.moduleId !== moduleId) || (workId && work?.id !== workId)) return [];
    return [{ item, work, label: issueStates[item.hostState] }];
  });
  return { ...page, items };
}

function draftErrorControl(source, index) {
  return '<div class="ide-gov-error-choice"><label>拟处理方式<select>' +
    dispositions.map((label, position) => '<option value="' + position + '">' + label + '</option>').join('') +
    '</select></label><button type="button" class="ide-gov-link" data-governance-error-draft="' + source + ':' + index +
    '">生成复盘单</button></div>';
}

function draftError(model, moduleId, choice, issue, details) {
  const { work, check, item } = issue;
  const label = dispositions[choice];
  if (!label) return;
  const results = list(details?.items).filter(result => result.status === 'fail');
  model.draft = {
    kind: 'errors', moduleId, title: '错误复盘单', work, sessionId: item?.sessionId, turn: item?.turn, ruleProposal: choice === 2,
    body: ['错误复盘 · 人工核对草稿', '拟处理方式：' + label,
      '现象：' + (issue.label ?? '独立检查失败'),
      '工作：' + (work?.title ?? '待核对'), draftRef('工作版本', work?.ref),
      item?.sessionId ? '原会话：' + item.sessionId + ' · 终止事件 #' + item.endSeq : null,
      item?.request?.text ? '输入：' + item.request.text : draftRef('验收输入', check?.acceptanceRef),
      draftRef('尝试', check?.attemptRef ?? item?.attemptRef),
      draftRef('原始回执', check?.objectRef ?? item?.receiptRef),
      ...results.map(result => '失败的验收项：' + (result.criterion ?? result.itemId) +
        (result.sampleId ? ' · 样本 ' + result.sampleId : '') + (result.reason ? ' · ' + result.reason : '')),
      ...results.flatMap(result => list(result.evidenceRefs).map(ref => draftRef('失败证据', ref))),
      '根本原因：' + (item?.diagnosis?.reason ?? '待核对（方法缺陷 / 工具故障 / 范围不匹配）'),
      '可确认的影响：' + (work?.title ? '已关联工作“' + work.title + '”，更广范围待核对。' : '目前只确认这次异常发生。'),
      '修复动作：' + (item?.repair?.summary ?? '待核对'),
      draftRef('关联检查', item?.recheck?.ref),
      item?.recheck?.ref ? '请核对回执中的检查时间、执行者和覆盖范围，确认是否针对本次修复做过独立复验。' : null,
      '生效范围与例外：', '人工理由：', '等待审批与正式登记',
      choice === 2 ? '规则提案：rule_id、允许的事实路径、条件、效果、理由、适用派发包及例外待填写。' : null,
      choice === 2 ? '受信办理：rules.save → rules.preview → rules.publish；发布后核对 rules/current 和采用该修订的派发包。' : null,
      choice === 2 ? '受信发布后需刷新审批；回执不完整时先核对原提交和已发布修订。' :
        choice === 1 ? '受信办理：把失败发生、方法和独立检查固定为 Skill Workflow 的反例证据。' :
          '受信办理：将完整发生登记到所属执行尝试，按稳定错误 ID 关联错误库。'
    ].filter(Boolean).join('\n'),
  };
}

function failedChecks(data, moduleId) {
  const rows = [];
  let partial = false;
  const candidates = moduleId ? data.worksOfModule(moduleId, { includeArchived: true }) : data.works();
  const works = candidates.filter(work => work.formalBinding?.taskRef);
  if (works.length > 8) partial = true;
  for (const work of works.slice(0, 8)) {
    const page = data.chain?.({ kind: 'work-checks', workId: work.id, limit: 50 });
    rows.push(...list(page?.items).filter(failedCheck).map(check => ({ check, work })));
    if (!page?.complete || list(page.coverage).some(item => item?.state !== 'complete')) partial = true;
  }
  return { rows, partial };
}

function failedCheck(check) {
  return check?.verdict === 'fail' && check.objectRef && check.attemptRef;
}

function observation(value) {
  if (value == null) return '';
  if (typeof value === 'object') return visible(value.display ?? value.text ?? value.value ?? '');
  return visible(value);
}

function checkEvidence(check, details) {
  const results = list(details?.items).filter(item => item.status === 'fail');
  return (results.length ? '<ul class="ide-gov-list">' +
    results.map(item => '<li><strong>' + visible(item.criterion ?? item.itemId ?? '验收项') + '</strong>' +
      (item.sampleId ? ' · 样本 ' + visible(item.sampleId) : '') +
      (item.expected != null ? '<p>期望 ' + observation(item.expected) + '</p>' : '') +
      (item.observed != null ? '<p>观察 ' + observation(item.observed) + '</p>' : '') +
      (item.reason ? '<p>' + visible(item.reason) + '</p>' : '') +
      list(item.evidenceRefs).map(ref => refRow(ref, '原始检查证据')).join('') + '</li>').join('') + '</ul>' :
    details?.status === 'loading' ? '<p role="status">正在读取失败样本…</p>' :
      '<p class="ide-gov-meta">还未读到失败样本的明细。</p>') +
    refRow(check.baselineRef, '执行基线') + refRow(check.acceptanceRef, '验收输入') +
    refRow(check.attemptRef, '失败尝试') + refRow(check.objectRef, '独立检查回执');
}

function renderArchive(ui, archive) {
  if (!archive.items.length && (archive.status === 'loading' || archive.status === 'idle' && ui.ctx?.readErrorLibrary)) {
    return '<p role="status">正在读取历史错误档案…</p>';
  }
  if (archive.status !== 'ready' && !archive.items.length) return '<p class="ide-gov-meta">' +
    (archive.status === 'denied' ? '当前会话没有读取项目错误档案的权限。' : visible(archive.reason || '暂时无法读取项目错误档案。')) + '</p>' +
    (ui.ctx?.readErrorLibrary ? '<button type="button" class="ide-gov-link" data-governance-archive-refresh>重新读取档案</button>' : '');
  const titleCounts = new Map();
  const titleOf = item => governanceText(item.title || '历史错误记录');
  for (const item of archive.items) {
    const title = titleOf(item);
    titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
  }
  return (archive.items.length ? '<div class="ide-gov-records">' + archive.items.map(item =>
    '<details><summary data-error-archive-entry><strong>' + escape(titleOf(item)) + '</strong>' +
    (titleCounts.get(titleOf(item)) > 1 && item.source ? '<span>' + escape(item.source) + '</span>' : '') + '</summary>' +
    (item.body ? '<pre class="ide-gov-source">' + visible(item.body) + '</pre>' :
      governanceGap('原始错误档案缺少正文', '暂未同步', '请核对文件版本。')) +
    sourceFile(ui, item.source, '打开历史档案') + technicalSource(item.source, '档案位置') +
    technicalSource(item.id, '档案编号') + technicalSource(item.digest, '档案摘要') + '</details>').join('') + '</div>'
    : governanceGap('项目里还没有错误档案', '未登记', '项目错误目录可用。')) +
    (archive.nextCursor ? '<button type="button" class="ide-gov-link" data-governance-archive-more' +
      (archive.status === 'loading' ? ' disabled' : '') + '>读取更多错误档案</button>' : '') +
    (archive.status === 'error' ? '<button type="button" class="ide-gov-link" data-governance-archive-refresh>重新读取档案</button>' : '');
}

function nativeRulesEntry(ui) {
  const sessionId = ui.ctx?.currentConversationId;
  return sessionId && ui.ctx?.host?.openSession && !ui.data.readState().stale &&
    ui.data.capabilityState('native-rules-workflow').available
    ? controls('在当前受管试验会话办理规则', sessionAction(sessionId), { semantic: 'adjudicate' }) : '';
}

function publishedRulePage(data) {
  const scope = data.scope();
  const page = data.workspace()?.governanceRules;
  return scope && page?.schema === 'published-rules/1' && page.projectId === scope.projectId &&
    page.storeId === scope.storeId && page.asOf === scope.asOf && Array.isArray(page.items) ? page : null;
}

function publishedRules(ui) {
  const { data } = ui;
  const scope = data.scope();
  const page = publishedRulePage(data);
  const releaseHelp = nativeRulesEntry(ui) + sourceFile(ui, operatorDocs.rules, '打开规则起草、预览与发布操作');
  if (!page) {
    return governanceGap('当前规则修订待核对', '暂未同步', '需要当前项目和已生效的规则目录。') + releaseHelp;
  }
  const items = list(page.items).filter(item => exactRef(item.ref, scope.projectId, 'rules'));
  const rows = items.length ? '<div class="ide-gov-records">' + items.map((item, index) =>
    '<details' + (index === 0 ? ' open' : '') + '><summary><strong>规则集 ' + visible(versionTag(item.ref)) + '</strong><span>生效快照 #' +
    visible(item.effectiveSeq ?? '待核对') + '</span></summary>' +
    (item.reason ? '<p>' + visible(item.reason) + '</p>' : '') +
    '<ul class="ide-gov-list">' + list(item.rules).map(rule => '<li><p>' +
      (rule.enabled ? '已启用' : '未启用') + ' · ' +
      ({ deny: '阻止派发', require_human: '请求人工处理', warn: '警告' }[rule.effect] ?? '效果待核对') +
      (rule.reason ? ' · ' + visible(rule.reason) : '') + '</p>' + technicalSource(rule.id, '规则标识') + '</li>').join('') +
    '</ul>' + refRow(item.ref, '当前已发布修订') + '</details>').join('') + '</div>'
    : governanceGap('当前项目未读到已发布规则', page.truncated ? '部分读取' : '未登记',
      '已从当前规则目录读取。');
  return '<p class="ide-gov-meta">规则随各任务选择的规则版本生效。</p>' + rows +
    (page.truncated ? governanceGap('规则读面覆盖有限', '部分读取', '请到项目规则目录核对其余记录。') : '') + releaseHelp;
}

function errorModel(ui, moduleId, model) {
  const issues = readScopedIssues(ui.data, moduleId);
  const checks = failedChecks(ui.data, moduleId);
  const projectId = ui.data.scope()?.projectId;
  const ruleItems = publishedRulePage(ui.data)?.items ?? [];
  const rows = [
    ...issues.items.map((row, index) => ({ ...row, index, source: 'turn',
      key: JSON.stringify([row.item.sessionId, row.item.endSeq, row.item.turn]) })),
    ...checks.rows.map((row, index) => ({ ...row, index, source: 'check', label: '独立检查未通过',
      key: JSON.stringify(row.check.objectRef) })),
  ].map(row => {
    const ruleRef = row.item?.disposition?.ruleRef;
    const publication = exactRef(ruleRef, projectId, 'rules') && ruleItems.find(item => sameRef(item?.ref, ruleRef));
    const category = publication ? 'rule' : typeof row.item?.diagnosis?.reason === 'string' && row.item.diagnosis.reason.trim()
      ? 'diagnosed' : 'pending';
    return { ...row, category, publication };
  });
  const selected = rows.find(row => row.key === model.errorSelection?.get(moduleId)) ?? rows[0];
  return { issues, checks, rows, selected };
}

function occurrenceDetails(ui, row) {
  const { item, work, check, source, index, label, publication } = row;
  const module = moduleName(ui.data, work?.moduleId);
  const session = item?.sessionId && ui.data.sessionOf?.(item.sessionId);
  const origin = [module, session?.title ?? work?.title, Number.isSafeInteger(item?.turn) ? '第 ' + item.turn + ' 回合' : '']
    .filter(Boolean).join(' · ');
  const link = conversationLink(ui, item?.sessionId, work, item?.turn, '打开原始报错对话') ||
    (check && work ? controls('查看检查所在尝试', attemptAction(work, check.attemptRef)) :
      work ? controls('查看关联工作', workAction(work)) : '');
  const diagnosis = item?.diagnosis?.reason;
  const suggested = item?.repair?.summary ?? (check ? '核对失败样本、实际读数与验收预期。' : '打开来源对话，核对异常前的操作与现场证据。');
  const symptom = item?.hostStateReason ?? item?.request?.text;
  const checkDetails = check ? ui.data.checkItems?.(work.id, check.objectRef) : null;
  return '<dl class="ide-gov-recap">' +
    '<div><dt>发生了什么</dt><dd><strong>' + visible(label) + '</strong>' +
    (symptom ? '<p>' + visible((item.hostStateReason ? '' : '当时的请求 · ') + symptom) + '</p>' : '') +
    evidenceTime(item?.endedAt ?? check?.createdAt) + '</dd></div>' +
    '<div><dt>发生位置</dt><dd><p>' + visible(origin || '来源位置还未读到。') + '</p>' + link + '</dd></div>' +
    '<div><dt>影响范围</dt><dd><p>' + visible(work?.title ?
      '已关联工作「' + work.title + '」。更广范围待核对。' : '已读记录仅确认本次发生。') + '</p></dd></div>' +
    '<div><dt>根本原因</dt><dd><p>' + visible(diagnosis || '原因待调查。') + '</p></dd></div>' +
    '<div><dt>建议处置</dt><dd><p>' + visible(suggested) + '</p></dd></div>' +
    '</dl>' +
    '<details class="ide-gov-tech"><summary>查看原始证据、修复与复验</summary>' +
    (check ? checkEvidence(check, checkDetails) : refRow(item?.receiptRef, '原始回执') +
      refRow(item?.attemptRef, '尝试编号') + technicalSource(item?.sessionId, '来源对话') +
      evidenceSource(ui, item?.repair?.ref, '修复依据') + evidenceSource(ui, item?.recheck?.ref, '关联检查') +
      (item?.recheck?.summary ? '<p class="ide-gov-meta">' + visible(item.recheck.summary) + '</p>' : '')) +
    (publication ? refRow(publication.ref, '关联的已发布规则') : '') + '</details>' +
    '<p class="ide-gov-meta">当前连接提供只读记录。选择复盘归类，生成可编辑、可复制的复盘单。</p>' +
    draftErrorControl(source, index);
}

function renderErrors(ui, moduleId, model) {
  const { issues, checks, rows, selected } = errorModel(ui, moduleId, model);
  const groups = [['pending', '待处理'], ['diagnosed', '已归因'], ['rule', '已沉淀为规则']];
  const groupsMarkup = rows.length ? groups.map(([id, title]) => {
    const items = rows.filter(row => row.category === id);
    return '<section class="ide-gov-error-group" data-error-group="' + id + '"><h3>' + title +
      (items.length ? '<small>' + items.length + '</small>' : '') + '</h3>' + (items.length ?
        '<ul class="ide-affected-list">' + items.map(row => {
          const title = row.item?.hostStateReason || row.item?.request?.text || row.work?.title || row.label;
          const context = [moduleName(ui.data, row.work?.moduleId), row.label,
            Number.isSafeInteger(row.item?.turn) ? '第 ' + row.item.turn + ' 回合' : ''].filter(Boolean).join(' · ');
          const direct = conversationLink(ui, row.item?.sessionId, row.work, row.item?.turn, '原对话');
          return '<li class="ide-gov-error-item"><button type="button" class="ide-gov-link" data-error-select="' + escape(row.key) +
            '" aria-pressed="' + (row === selected) + '"><span><strong>' + visible(truncate(title, 80)) +
            '</strong><small>' + visible(context) + '</small></span></button>' + direct + '</li>';
        }).join('') + '</ul>' : '<p class="ide-gov-meta">已读范围内暂无记录。</p>') + '</section>';
  }).join('') : '';
  const coverage = issueCoverage(issues);
  const empty = coverage ? '<p class="ide-gov-meta" role="status">' + coverage + '</p>' : '';
  const noRows = !rows.length && !issues.stale && issues.status === 'available'
    ? '<p class="ide-gov-meta">本次读到的对话与检查中没有异常记录。</p>' : '';
  const pagination = issues.nextCursor ? '<button type="button" class="ide-gov-link" data-governance-older-issues>读取更早回合</button>' : '';
  const archive = moduleId ? '' : section('项目历史错误档案', renderArchive(ui, model.errorArchive));
  const showArchiveByResult = Boolean(noRows && archive);
  const supporting = moduleId ? '' : '<details class="ide-gov-tech" data-governance-archive-disclosure' +
    (model.archiveExpanded ? ' open' : '') + '><summary>' +
    (showArchiveByResult ? '查看项目已发布规则' : '查看项目错误档案与已发布规则') + '</summary>' +
    (showArchiveByResult ? '' : archive) + section('项目已发布规则', publishedRules(ui)) + '</details>';
  const occurrences = section('异常记录', empty + noRows + groupsMarkup + pagination +
    (checks.partial || workCoverageLimited(ui.data) ? '<p class="ide-gov-meta">只读到部分工作或检查记录。</p>' : ''));
  if (showArchiveByResult) {
    return '<div class="ide-gov-columns ide-error-review ide-error-history"><div class="ide-gov-index">' +
      occurrences + archive + supporting + '</div></div>';
  }
  return '<div class="ide-gov-columns ide-error-review">' + occurrences +
    '<div class="ide-gov-inspector">' + (selected ? section('错误复盘', occurrenceDetails(ui, selected)) +
      preparedDraft(ui, model, 'errors', moduleId) : '') + supporting +
    '</div></div>';
}

export function renderGovernance(ui, kind, moduleId) {
  if (!Object.hasOwn(governanceLabels, kind)) return '';
  const data = ui.data;
  const byId = data.moduleIndex().byId;
  const module = moduleId ? byId.get(moduleId) : null;
  const model = controller(data);
  const registered = kind === 'versions' ? registeredVersionOptions(data) : [];
  const selected = module || registered.some(row => row.id === moduleId) ? moduleId : '';
  if (module) model.lastModuleId = moduleId;
  const returnModule = !moduleId && model.lastModuleId ? byId.get(model.lastModuleId) : null;
  const options = [...byId.values()].filter(row => !row.archived || row.id === selected);
  const body = !selected && moduleId
    ? governanceGap('当前模块未读到', '暂未同步', '等待项目目录返回该模块，或切换到项目范围。')
    : kind === 'versions'
      ? renderVersionGovernance(ui, moduleId, model)
      : kind === 'skills' ? renderSkills(ui, moduleId, model) : renderErrors(ui, moduleId, model);
  const option = (id, label) => '<option value="' + escape(id) + '"' + (id === selected ? ' selected' : '') + '>' + visible(label) + '</option>';
  const businessOptions = options.map(row => option(row.id, modulePathText(row, byId))).join('');
  const registeredOptions = registered.map(row => option(row.id, row.label)).join('');
  const scopeOptions = registeredOptions
    ? (businessOptions ? '<optgroup label="业务模块">' + businessOptions + '</optgroup>' : '') +
      '<optgroup label="已登记资料模块">' + registeredOptions + '</optgroup>'
    : businessOptions;
  const scopeControl = '<div class="ide-gov-scope"><button type="button" class="ide-gov-link" aria-pressed="' + !moduleId +
    '" data-action="' + ontologyAction(kind, null) + '">整个项目</button>' +
    (returnModule ? controls(modulePathText(returnModule, byId), ontologyAction(kind, returnModule.id)) : '') +
    '<label>按模块查看<select data-governance-scope aria-label="按模块查看"' +
    (kind === 'versions' && !scopeOptions ? ' disabled><option value="">暂无模块</option>' : '><option value="">所有模块</option>') +
    scopeOptions + '</select></label></div>';
  const title = governanceLabels[kind];
  const publish = kind === 'versions' ? controls('修订需求并发布新版', 'module-ide:ide:open-requirement-editor',
    { semantic: 'primary', extra: 'data-version-publish' }) : '';
  return '<div class="ide-surface ide-ontology" data-governance-kind="' + kind + '">' +
    '<header class="ide-gov-page-head"><h1>' + title + '</h1>' + publish + scopeControl + '</header>' + body + '</div>';
}

export function renderGovernanceHud(ui, moduleId, { workId } = {}) {
  const data = ui.data;
  const model = controller(data);
  if (!moduleId) return projectPortals(ui, model);
  const works = data.worksOfModule(moduleId).filter(work => !workId || work.id === workId);
  const conflict = works.find(work => data.workVersion(work).changed && !selectVersionImpact(data, work)?.decision);
  const version = conflict && data.workVersion(conflict);
  const versionStatus = conflict ? '沿用旧需求 ' + version.fixedTag + ' → ' + version.currentTag :
    works.length ? '查看任务使用的需求版本' : '查看模块版本';
  const learning = readScopedLearning(data, moduleId, workId);
  const uses = learning.items.flatMap(item => item.uses).filter(use =>
    use.action_state === 'action_observed' && exactRef(skillRefOf(use), data.scope()?.projectId));
  const sources = catalogEntries(model.skillCatalog, null);
  const scopedSkill = uses[0] && sources.find(item => item.id === skillRefOf(uses[0]).object_id);
  const formal = readFormalSkillUsage(data, moduleId, workId).items.find(item => item.methodDigest &&
    (item.stage === 'tool_result' || item.stage === 'finish' || item.stage === 'correction'));
  const skillStatus = formal ? formal.skillId + ' ' + formal.version :
    scopedSkill ? scopedSkill.title + ' ' + versionTag(skillRefOf(uses[0]))
    : uses.length ? uses.length + ' 条已核对的技能使用记录' :
      learning.status === 'ready' ? '本页未读到已核实的技能使用记录' : '技能使用记录待核对';
  const observed = readScopedIssues(data, moduleId, workId);
  const checks = works.find(work => work.formalBinding?.taskRef);
  const failed = checks ? list(data.chain?.({ kind: 'work-checks', workId: checks.id, limit: 50 })?.items).filter(failedCheck).length : 0;
  const errorStatus = failed ? failed + ' 项失败回执' + (observed.items.length ? ' · ' + observed.items.length + ' 条异常回合' : '') :
    observed.items.length ? observed.items.length + ' 项异常 · 已读范围' : '错误记录待核对';
  return '<nav class="ide-governance-hud" aria-label="查看关联记录">' +
    [['versions', versionStatus, conflict ? 'warn' : 'info'],
      ['skills', skillStatus, formal || uses.length ? 'info' : 'muted'],
      ['errors', errorStatus, failed || observed.items.length ? 'bad' : 'muted']].map(([kind, label, tone]) =>
      '<button type="button" class="ide-gov-chip" data-action="' + ontologyAction(kind, moduleId) + '"' +
      (workId ? ' data-governance-origin-work="' + escape(workId) + '"' : '') +
      ' data-tone="' + tone + '"><span>' + governanceLabels[kind] + '</span><strong>' + visible(label) +
    '</strong></button>').join('') + '</nav>';
}

const portalIcons = {
  skills: '<path d="M8 3c0 8 8 6 8 14v4M16 3c0 8-8 6-8 14v4M9 6h6M9 18h6M8 12h8"/>',
  versions: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 7v10m2-2c0-4 10-1 10-8"/>',
  errors: '<path d="M12 22s7-4 7-11V6l-7-4-7 4v5c0 7 7 11 7 11Z"/><path d="M12 7v5m0 4h.01"/>',
};

function workCoverageLimited(data) {
  const truncated = data.projection()?.coverage?.truncated;
  return truncated === true || list(truncated).some(field => ['works', 'project_work', 'businessModules', 'impacts'].includes(field));
}

function versionSummary(data) {
  const requirement = data.requirement?.();
  const current = requirement?.ref;
  const projectId = data.scope()?.projectId;
  if (!projectId || requirement && !exactRef(current, projectId)) return '需求版本待核对';
  const partial = workCoverageLimited(data) || list(data.projection()?.coverage?.truncated).includes('versions');
  if (!current) return partial ? '本次未读到已发布的需求版本' : '项目尚未发布需求版本';
  const drift = data.works().filter(work => !work.archived && (work.disposition === 'open' || work.disposition == null) &&
    data.workVersion(work).changed && !selectVersionImpact(data, work)?.decision);
  const moduleCount = new Set(drift.map(work => work.moduleId).filter(Boolean)).size;
  const affected = drift.length ? drift.length + ' 项工作待核对' + (moduleCount ? '（' + moduleCount + ' 个模块）' : '') : '';
  return ['需求' + humanVersion(current), affected, partial && '仅含已读工作与版本记录'].filter(Boolean).join(' · ');
}

function skillSummary(ui, model) {
  const learning = readScopedLearning(ui.data, null);
  const formal = readFormalSkillUsage(ui.data, null);
  const totals = skillTotals(ui, skillRoster(ui, null, model, learning, formal), model, learning, formal);
  const items = list(model.skillCatalog.items);
  const scopes = [['project', '项目'], ['shared', '共享'], ['framework', '框架'], ['global', '全局'], ['module', '模块']];
  const scopeCounts = scopes.flatMap(([scope, label]) => {
    const count = items.filter(item => item?.scope === scope).length;
    return count ? [label + ' ' + count] : [];
  });
  const catalog = totals.catalog ? '已登记 ' + totals.catalog + ' 项技能' +
    (scopeCounts.length ? '（' + scopeCounts.join('、') + '）' : '') : '当前目录未读到已登记技能';
  const discoveryCount = list(model.skillCatalog.discovered).filter(item => !item.alreadyRegistered).length;
  return [skillCatalogStatus(model.skillCatalog, ui).replace(/。$/u, '') || catalog,
    discoveryCount > 0 && '另发现 ' + discoveryCount + ' 个未登记入口',
    totals.reuse > 0 && '跨模块使用 ' + totals.reuse + ' 条',
    totals.recommended > 0 && totals.recommended + ' 项四维均有满分记录',
    skillUsageCoverage(learning, formal)].filter(Boolean).join(' · ');
}

function issueCoverage(issues) {
  if (issues.stale) return '近期对话记录需要刷新。';
  if (issues.status === 'loading') return '正在读取近期对话记录…';
  if (issues.status !== 'available') return '近期对话记录暂不可读。';
  if (issues.nextCursor || issues.older || issues.limited || list(issues.gaps).length) return '仅含部分对话记录。';
  return '';
}

function projectPortals(ui, model) {
  const observed = readScopedIssues(ui.data, null);
  const issueStatus = issueCoverage(observed);
  const recent = observed.status === 'available' && !observed.stale
    ? (observed.items.length ? '本次读到 ' + observed.items.length + ' 条异常回合' : '本次读到的对话没有异常回合') : '';
  const rules = publishedRulePage(ui.data);
  const enabled = (rules?.items ?? []).filter(item => exactRef(item?.ref, ui.data.scope()?.projectId, 'rules'))
    .flatMap(item => list(item.rules)).filter(rule => rule?.enabled === true).length;
  const ruleStatus = !rules ? '已发布规则待核对' : enabled ? '已读规则中 ' + enabled + ' 条已启用' :
    rules.truncated ? '仅读到部分规则' : '';
  const summaries = {
    versions: versionSummary(ui.data),
    skills: skillSummary(ui, model),
    errors: [recent, issueStatus, ruleStatus].filter(Boolean).join(' · '),
  };
  return '<section class="desk-project-portals"><h2>项目记录</h2>' +
    (ui.data.readState().stale ? '<p class="ide-gov-meta">连接中断，以下为上次读取的项目记录。</p>' : '') +
    '<nav class="ide-governance-hud" aria-label="项目记录">' +
    Object.entries(summaries).map(([kind, summary]) => `<button type="button" class="desk-project-portal" data-project-portal="${kind}" data-action="${ontologyAction(kind, null)}">
      <span class="desk-portal-title"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${portalIcons[kind]}</svg>
      <strong>${governanceLabels[kind]}</strong><span aria-hidden="true">→</span></span>
      <span class="desk-portal-description">${portalDescriptions[kind]}</span>
      <span class="desk-portal-metrics">${visible(summary)}</span></button>`).join('') + '</nav></section>';
}

async function readCatalog(ui, model, kind, cursor = null) {
  const { data, ctx } = ui;
  const archive = kind === 'errors';
  const modelKey = archive ? 'errorArchive' : 'skillCatalog';
  const read = archive ? ctx?.readErrorLibrary : ctx?.readSkillCatalog;
  const page = model[modelKey];
  if (page.status === 'loading' && page.isCurrent?.() || typeof read !== 'function') return;
  const scope = data.scope();
  if (!scope) return;
  const currentScene = ui.captureReadScope?.() ?? (() => true);
  const isCurrent = () => {
    const now = data.scope();
    return page.isCurrent === isCurrent && controller(data) === model && currentScene() &&
      now?.projectId === scope.projectId && now?.storeId === scope.storeId && now?.asOf === scope.asOf;
  };
  page.isCurrent = isCurrent;
  page.status = 'loading';
  try {
    const result = await read(cursor == null ? {} : { cursor });
    if (!isCurrent()) return;
    if (result?.code === 'PERMISSION_DENIED') {
      Object.assign(page, { status: 'denied', items: [], nextCursor: null, discovered: [], writable: false });
      return;
    }
    if (!archive && result?.status === 'unavailable' &&
      (result.projectId !== scope.projectId || result.storeId !== scope.storeId)) {
      Object.assign(page, { status: 'error', items: [], discovered: [], writable: false });
      return;
    }
    if (result?.status !== 'available') {
      const reason = archive
        ? (result?.reason === '此项目没有登记历史错误目录。' ? '此项目未登记历史错误目录。' : '')
        : (result?.reason === '此项目没有登记 Skill 目录。' ? '此项目未登记技能目录。' : '');
      Object.assign(page, { status: 'unavailable', reason, items: [], nextCursor: null,
        ...(archive ? {} : { discovered: list(result?.discovered), writable: result?.writable }) });
      return;
    }
    const current = result.data;
    if (current?.projectId !== scope.projectId || current?.storeId !== scope.storeId || !Array.isArray(current.items) ||
      (cursor && page.version !== current.version)) {
      Object.assign(page, { status: 'error', items: [], nextCursor: null,
        ...(archive ? {} : { discovered: [], writable: false }) });
      return;
    }
    Object.assign(page, { status: 'ready', version: current.version,
      items: [...(cursor ? page.items : []), ...list(current.items)], nextCursor: current.nextCursor ?? null,
      ...(archive ? {} : { discovered: list(result.discovered), writable: result.writable }) });
  } catch (error) {
    if (!isCurrent()) return;
    const denied = error?.status === 403 || error?.status === 404;
    Object.assign(page, { status: denied ? 'denied' : 'error',
      ...(denied || error?.status === 409 ? { items: [], nextCursor: null,
        ...(archive ? {} : { discovered: [], writable: false }) } : {}) });
  } finally {
    if (isCurrent()) data.render();
  }
}

function bindSkillEditor(ui, root, surface, model, moduleId) {
  const editor = model.skillEditor;
  const render = selector => {
    ui.data.render();
    root.querySelector(selector)?.focus({preventScroll: true});
  };
  for (const operation of ['create', 'import']) {
    const selector = `[data-skill-${operation}-open]`;
    surface.querySelector(selector)?.addEventListener('click', () => {
      if (model.skillEditor?.busy) return;
      const reopen = operation !== model.skillEditor?.operation;
      model.skillNotice = '';
      model.skillEditor = reopen ? {operation, values: {
        skillId: '', discoveryName: '', description: '', body: '', content: '', filename: '', syncAgentsDiscovery: false,
      }} : null;
      render(reopen ? '[data-skill-editor] input' : selector);
    });
  }
  const form = surface.querySelector('[data-skill-editor]');
  if (!editor || !form) return;
  const {values, operation} = editor;
  const sceneCurrent = ui.captureReadScope?.() ?? (() => true);
  const scopeCurrent = () => controller(ui.data) === model;
  const updateError = message => {
    editor.error = message;
    const alert = form.querySelector('[role="alert"]');
    alert.textContent = message;
    alert.hidden = !message;
  };
  const updatePreview = () => {
    const preview = form.querySelector('[data-skill-import-preview]');
    if (preview) preview.textContent = skillImportPreview(values);
  };
  form.addEventListener('input', ({target}) => {
    if (!Object.hasOwn(values, target.name)) return;
    values[target.name] = target.type === 'checkbox' ? target.checked : target.value;
    if (target.name === 'content') editor.pendingFile = null;
    updatePreview();
  });
  form.querySelector('[data-skill-editor-cancel]').addEventListener('click', () => {
    model.skillEditor = null;
    render(`[data-skill-${operation}-open]`);
  });
  form.querySelector('[data-skill-import-file]')?.addEventListener('change', async ({target}) => {
    const file = target.files?.[0];
    if (!file) return;
    const task = Promise.resolve().then(async () => {
      try {
        if (file.size > skillBodyLimit) throw new Error('size');
        const content = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(await file.arrayBuffer());
        if (editor.pendingFile !== task || model.skillEditor !== editor || !scopeCurrent()) return;
        Object.assign(values, {content, filename: file.name});
        const active = root.querySelector('[data-skill-editor="import"]');
        if (!sceneCurrent() || !active) return;
        active.querySelector('[name="content"]').value = content;
        active.querySelector('[data-skill-import-filename]').textContent = file.name;
        active.querySelector('[data-skill-import-preview]').textContent = skillImportPreview(values);
        if (active === form) updateError('');
      } catch {
        if (editor.pendingFile !== task || !scopeCurrent() || model.skillEditor !== editor) return false;
        editor.error = '请选择 128 KB 以内的 UTF-8 文本文件。';
        if (sceneCurrent()) {
          if (root.querySelector('[data-skill-editor="import"]') === form) updateError(editor.error);
          else ui.data.render();
        }
        return false;
      }
      return true;
    });
    editor.pendingFile = task;
    await task;
  });
  async function submit(relativePath) {
    if (model.skillCatalog.writable === false || editor.busy || !scopeCurrent() || model.skillEditor !== editor || !sceneCurrent()) return;
    const create = operation === 'create';
    const write = create ? ui.ctx.createSkill : ui.ctx.importSkill;
    if (!write) return;
    editor.busy = true;
    editor.error = '';
    render('[data-skill-editor] h3');
    try {
      if (!relativePath && !create && (await editor.pendingFile) === false) return;
      if (model.skillCatalog.writable === false || !scopeCurrent() || !sceneCurrent()) return;
      const skillId = values.skillId.trim();
      const syncAgentsDiscovery = values.syncAgentsDiscovery;
      const input = create ? {
        skillId, description: values.description, body: values.body, syncAgentsDiscovery,
        ...(values.discoveryName.trim() ? {discoveryName: values.discoveryName.trim()} : {}),
      } : relativePath ? {relativePath, syncAgentsDiscovery} : {
        content: values.content, syncAgentsDiscovery, ...(skillId ? {skillId} : {}),
        ...(values.filename ? {filename: values.filename} : {}),
      };
      const result = await write(input);
      if (!scopeCurrent()) return;
      const catalog = result?.catalog;
      const id = result?.skill?.skill_id;
      const scope = ui.data.scope();
      if (result?.status !== (create ? 'created' : 'imported') || catalog?.status !== 'available' ||
        catalog.data?.projectId !== scope?.projectId || catalog.data?.storeId !== scope?.storeId ||
        !list(catalog.data.items).some(item => item.id === id)) {
        throw new Error(result?.reason || '暂未确认技能保存结果，请重新读取技能目录。');
      }
      Object.assign(model.skillCatalog, {status: 'ready', version: catalog.data.version, items: catalog.data.items,
        discovered: list(catalog.discovered), writable: catalog.writable, isCurrent: null});
      model.savedSkill = {moduleId, id};
      model.skillSelection ??= new Map();
      model.skillSelection.set(moduleId, 'catalog:' + id);
      model.skillEditor = null;
      model.skillNotice = (create ? '已创建技能 ' : '已导入技能 ') + id +
        (syncAgentsDiscovery && !result.discoverySynced ? '。未写入 .agents/skills/ 发现入口。' : '');
      if (sceneCurrent()) render('.desk-skill-roster [aria-pressed="true"]');
    } catch (error) {
      if (!scopeCurrent()) return;
      editor.error = error?.message || '暂时无法保存技能。';
    } finally {
      editor.busy = false;
      if (scopeCurrent() && sceneCurrent() && model.skillEditor === editor) render('[data-skill-editor] [type="submit"]');
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit();
  });
  for (const button of form.querySelectorAll('[data-skill-import-discovered]')) {
    button.addEventListener('click', () => {
      const path = button.dataset.skillImportDiscovered;
      if (list(model.skillCatalog.discovered).some(item => item.source === path && !item.alreadyRegistered)) void submit(path);
    });
  }
}

export function bindGovernance(ui, root) {
  const surface = root?.querySelector('.ide-ontology');
  const kind = surface?.dataset.governanceKind;
  const model = controller(ui.data);
  const hud = root?.querySelector('.ide-governance-hud');
  if (!surface && !hud) return;
  if ((kind === 'skills' || hud) && ui.data.learning?.()?.status === 'idle') {
    queueMicrotask(() => ui.ctx?.loadLearning?.());
  }
  const shouldRead = page => page.status === 'idle' || page.status === 'loading' && !page.isCurrent?.();
  const scheduleRead = kind => {
    const currentScene = ui.captureReadScope?.() ?? (() => true);
    queueMicrotask(() => {
      if (controller(ui.data) === model && currentScene()) void readCatalog(ui, model, kind);
    });
  };
  if ((kind === 'skills' || hud) && shouldRead(model.skillCatalog) && ui.ctx?.readSkillCatalog) {
    scheduleRead('skills');
  }
  if (!surface) return;
  const moduleId = surface.querySelector('[data-governance-scope]')?.value || null;
  const showDraft = () => {
    ui.data.render();
    queueMicrotask(() => {
      if (controller(ui.data) === model) root.querySelector('[data-governance-draft]')?.focus();
    });
  };
  const editor = surface.querySelector('[data-governance-draft]');
  editor?.addEventListener('input', () => { if (model.draft) model.draft.body = editor.value; });
  surface.querySelector('[data-governance-draft-copy]')?.addEventListener('click', async () => {
    if (!editor || controller(ui.data) !== model) return;
    try {
      await surface.ownerDocument.defaultView.navigator.clipboard.writeText(editor.value);
      ui.data.notify?.('已复制草稿。');
    } catch {
      editor.focus();
      editor.select();
      ui.data.notify?.('已选中草稿，可使用复制快捷键。');
    }
  });
  surface.querySelector('[data-governance-draft-close]')?.addEventListener('click', () => {
    model.draft = null;
    ui.data.render();
  });
  for (const button of surface.querySelectorAll('[data-governance-source]')) {
    const path = button.dataset.governanceSource;
    const current = ui.captureReadScope?.() ?? (() => controller(ui.data) === model);
    button.addEventListener('click', () => {
      if (!current() || !validSourceFile(path)) return;
      const unavailable = () => {
        if (current()) ui.data.notify?.('暂时无法打开原文件，可展开页面上的来源记录核对。');
      };
      void Promise.resolve().then(async () => {
        if (!current()) return;
        if (!ui.ctx?.readGovernanceSource) return ui.ctx?.openHostFile?.(path, button);
        const text = await ui.ctx.readGovernanceSource(path);
        if (current()) ui.ctx.dialog(path, '<pre class="desk-source-text">' + escape(text) + '</pre>');
      })
        .then(result => { if (result === false) unavailable(); }, unavailable);
    });
  }
  surface.querySelector('[data-governance-scope]')?.addEventListener('change', event => {
    const moduleId = event.currentTarget.value;
    const button = surface.ownerDocument.createElement('button');
    button.type = 'button';
    button.hidden = true;
    button.dataset.action = ontologyAction(kind, moduleId);
    surface.append(button);
    button.click();
    button.remove();
  });
  if (kind === 'versions') bindVersionGovernance(ui, surface, model);
  if (kind === 'skills') {
    bindSkillEditor(ui, root, surface, model, moduleId);
    for (const button of surface.querySelectorAll('[data-skill-select]')) {
      button.addEventListener('click', () => {
        if (controller(ui.data) !== model) return;
        model.skillSelection ??= new Map();
        model.skillSelection.set(moduleId, button.dataset.skillKey);
        ui.data.render();
        root.querySelector('.desk-skill-roster [aria-pressed="true"]')?.focus({ preventScroll: true });
      });
    }
    surface.querySelector('[data-skill-catalog-retry]')?.addEventListener('click', () => void readCatalog(ui, model, 'skills'));
    surface.querySelector('[data-governance-learning-more]')?.addEventListener('click', () => {
      void ui.ctx?.loadLearning?.(ui.data.learning?.()?.page?.nextCursor);
    });
    const roster = skillRoster(ui, moduleId, model, readScopedLearning(ui.data, moduleId), readFormalSkillUsage(ui.data, moduleId));
    const formal = readFormalSkillUsage(ui.data, moduleId).items;
    for (const button of surface.querySelectorAll('[data-governance-skill-publish], [data-governance-skill-promote]')) {
      button.addEventListener('click', () => {
        const raw = button.dataset.governanceSkillPublish;
        const index = Number(raw ?? button.dataset.governanceSkillPromote);
        const entry = roster.find(value => value.index === index && value.key.startsWith(raw == null ? 'experience:' : 'catalog:'));
        if (!entry || controller(ui.data) !== model) return;
        const marking = Object.hasOwn(button.dataset, 'governanceSkillNote');
        const observed = entry.observed[0];
        const uses = entry.uses.length || !observed ? entry.uses : [{
          work: observed.work, ref: observed.ref, result: { session_id: observed.sessionId }, action_state: observed.stage,
        }];
        draftSkill(model, moduleId, { ...entry.item, uses, assessment: entry.assessment, verifiedSource: observed }, marking);
        showDraft();
      });
    }
    for (const button of surface.querySelectorAll('[data-governance-formal-skill]')) {
      button.addEventListener('click', () => {
        const record = formal[Number(button.dataset.governanceFormalSkill)];
        if (!moduleId || !record?.methodDigest || controller(ui.data) !== model) return;
        draftSkill(model, moduleId, { title: record.skillId, version: record.version, assessment: record.assessment,
          summary: record.summary,
          uses: [{ work: record.work, ref: record.ref, result: { session_id: record.sessionId },
            action_state: record.stage, assessment: record.assessment }],
          verifiedSource: record,
        });
        showDraft();
      });
    }
  }
  if (kind === 'errors') {
    const archiveDisclosure = surface.querySelector('[data-governance-archive-disclosure]');
    archiveDisclosure?.querySelector('summary')?.addEventListener('click', event => {
      event.preventDefault();
      if (controller(ui.data) === model) model.archiveExpanded = archiveDisclosure.open = !archiveDisclosure.open;
    });
    archiveDisclosure?.addEventListener('toggle', () => {
      if (archiveDisclosure.isConnected && controller(ui.data) === model) model.archiveExpanded = archiveDisclosure.open;
    });
    if (shouldRead(model.errorArchive) && ui.ctx?.readErrorLibrary && !moduleId) {
      scheduleRead('errors');
    }
    surface.querySelector('[data-governance-archive-more]')?.addEventListener('click', () => {
      void readCatalog(ui, model, 'errors', model.errorArchive.nextCursor);
    });
    surface.querySelector('[data-governance-archive-refresh]')?.addEventListener('click', () => {
      void readCatalog(ui, model, 'errors');
    });
    surface.querySelector('[data-governance-older-issues]')?.addEventListener('click', () => ui.data.loadOlderResults());
    const { rows } = errorModel(ui, moduleId, model);
    for (const button of surface.querySelectorAll('[data-error-select]')) {
      button.addEventListener('click', () => {
        if (controller(ui.data) !== model) return;
        model.errorSelection ??= new Map();
        model.errorSelection.set(moduleId, button.dataset.errorSelect);
        if (model.draft?.kind === 'errors') model.draft = null;
        ui.data.render();
        root.querySelector('[data-error-select][aria-pressed="true"]')?.focus({ preventScroll: true });
      });
    }
    for (const button of surface.querySelectorAll('[data-governance-error-draft]')) {
      button.addEventListener('click', () => {
        const [source, index] = button.dataset.governanceErrorDraft.split(':');
        const row = rows.find(item => item.source === source && item.index === Number(index));
        const choice = Number(button.closest('.ide-gov-error-choice')?.querySelector('select')?.value);
        if (!row || !dispositions[choice] || controller(ui.data) !== model) return;
        const details = row.check ? ui.data.checkItems?.(row.work.id, row.check.objectRef) : null;
        draftError(model, moduleId, choice, row, details);
        showDraft();
      });
    }
  }
}
