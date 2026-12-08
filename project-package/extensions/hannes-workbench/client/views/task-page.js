import { taskFor, conversationFor, STATUS } from '../workspace-data.js';

import { evidenceSummaryFor } from '../workspace-evidence.js';
import { createBranchForm, branchFormSources } from '../workspace-task-form.js';

import { deriveNextAction } from '../next-action.js';
import { renderTaskHead, renderUnknownCards, renderTimeline, renderEvidenceCard } from '../inbox-board.js';

import { renderExperience } from '../experience.js';

import { wsHTML } from '../ui/workspace-html.js';
import { readableStatus } from '../ui/status.js';
const { e, b, tag, section, empty, table, tabs, head, detailRows } = wsHTML;

export function createTaskPageViews(ctx) {
  const {
    state,
    ui,
    data,
    workflow,
    capability,
    options,
    render,
    conversationRows,
    filterConversation,
    requirementRows,
    loadExperience,
  } = ctx;
  function stageFor(tab) {
    return (
      {
        overview: 'design',
        requirements: 'design',
        plans: 'design',
        design: 'design',
        attempts: 'execution',
        execution: 'execution',
        evidence: 'closeout',
        closeout: 'closeout',
      }[tab] ?? 'design'
    );
  }
  function formsForTask(d, t, selected) {
    let forms = ui.branchForms[t.id];
    if (!forms?.length) {
      const plan =
        d.plans.find((item) => item.id === selected) ?? d.plans.find((item) => t.planIds.includes(item.id));
      if (!plan) return [];
      forms = [createBranchForm({ task: t, plan, requirements: d.requirements, id: 'branch-1' })];
      ui.branchForms[t.id] = forms;
      ui.activeBranch[t.id] = forms[0].id;
    }
    if (!forms.some((form) => form.id === ui.activeBranch[t.id])) ui.activeBranch[t.id] = forms[0].id;
    return forms;
  }
  function sourceStale(form, t, plan, d) {
    return (
      form.taskRevision !== t.revision ||
      !plan ||
      form.planRevision !== plan.revision ||
      form.requirements.some((ref) => d.requirements.find((q) => q.id === ref.id)?.revision !== ref.revision)
    );
  }
  function branchFormView(d, t, selected) {
    const forms = formsForTask(d, t, selected),
      activeId = ui.activeBranch[t.id],
      form = forms.find((item) => item.id === activeId);
    if (!form) return empty('没有可编辑的分支表单', '先确认任务来源和方案版本。');
    const plan = d.plans.find((item) => item.id === form.planId),
      stale = sourceStale(form, t, plan, d),
      sources = branchFormSources(form, t, plan, form.requirements);
    const field = (label, name, value, multiline = false) =>
      '<label class="branch-field"><span>' +
      label +
      '</span>' +
      (multiline
        ? '<textarea data-branch-task="' +
          e(t.id) +
          '" data-branch-id="' +
          e(form.id) +
          '" data-branch-field="' +
          e(name) +
          '">' +
          e(value) +
          '</textarea>'
        : '<input data-branch-task="' +
          e(t.id) +
          '" data-branch-id="' +
          e(form.id) +
          '" data-branch-field="' +
          e(name) +
          '" value="' +
          e(value) +
          '">') +
      '</label>';
    const selector =
      '<label class="branch-field"><span>采用方案版本</span><select data-branch-task="' +
      e(t.id) +
      '" data-branch-id="' +
      e(form.id) +
      '" data-branch-field="planId">' +
      d.plans
        .filter((item) => t.planIds.includes(item.id))
        .map(
          (item) =>
            '<option value="' +
            e(item.id) +
            '" ' +
            (item.id === form.planId ? 'selected' : '') +
            '>' +
            e(item.title) +
            ' · ' +
            e(item.revision) +
            '</option>',
        )
        .join('') +
      '</select></label>';
    const formKey = '' + t.id + ':' + form.id + '';
    return (
      '<section class="branch-form-editor" aria-labelledby="branch-form-title"><di' +
      'v class="branch-form-heading"><div><span class="eyebrow">BRANCH TASK FORM</' +
      'span><h2 id="branch-form-title">执行表单草稿</h2><p>设计基线通过此表单映射到独立分支；当前只保存在本页面内存。' +
      '</p></div><div class="branch-form-revision" data-branch-meta="' +
      e(formKey) +
      '">本地 r' +
      form.revision +
      '' +
      (form.frozenRevision === form.revision
        ? ' · 已固定'
        : form.frozenRevision != null
          ? ' · 固定版本已过期'
          : ' · 草稿') +
      '' +
      (stale ? ' · 来源已变化' : '') +
      '</div></div><div class="branch-list" aria-label="本地分支草稿">' +
      forms
        .map((item) =>
          b(
            '<strong>' +
              e(item.id) +
              '</strong><small>' +
              e(item.title) +
              ' · r' +
              item.revision +
              '</small>',
            'branch-select:' + t.id + ':' + item.id,
            'branch-choice ' + (item.id === form.id ? 'selected' : ''),
            'aria-pressed="' + (item.id === form.id) + '"',
          ),
        )
        .join('') +
      '' +
      b('添加并行草稿', 'branch-add:' + t.id, 'branch-add') +
      '</div><div class="branch-form-grid">' +
      field('分支任务名称', 'title', form.title) +
      '' +
      selector +
      '' +
      field('执行范围', 'scope', form.scope, true) +
      '' +
      field('预算与输出限制', 'budget', form.budget) +
      '' +
      field('预期输出', 'outputs', form.outputs) +
      '' +
      field('停止与未知规则', 'stopRule', form.stopRule, true) +
      '</div><div class="branch-acceptance"><div class="section-title"><h3>验收映射</h' +
      '3><span data-branch-count="' +
      e(formKey) +
      '">' +
      form.requirementIds.length +
      ' / ' +
      form.requirements.length +
      ' 项已纳入</span></div>' +
      form.requirements
        .map((ref) => {
          const req = d.requirements.find((item) => item.id === ref.id);
          return (
            '<label class="branch-requirement"><input type="checkbox" data-branch-task="' +
            e(t.id) +
            '" data-branch-id="' +
            e(form.id) +
            '" data-branch-requirement="' +
            e(ref.id) +
            '" ' +
            (form.requirementIds.includes(ref.id) ? 'checked' : '') +
            '><span><strong>' +
            e(ref.id) +
            ' · ' +
            e(req?.title ?? '需求名称未知') +
            '</strong><small>' +
            e(ref.revision) +
            ' · ' +
            e(ref.check ?? '验收方式未知') +
            '' +
            (ref.required ? ' · 必需' : '') +
            '</small></span></label>'
          );
        })
        .join('') +
      '</div><details class="branch-provenance" open><summary>来源与版本</summary>' +
      detailRows([
        ['任务基线', sources.task],
        ['方案', '' + form.planId + '@' + form.planRevision + ''],
        ['需求来源', sources.requirements.join(' · ') || 'unknown'],
        ['模块包', '' + sources.module + ' · 版本 unknown'],
        ['内容 digest', 'unknown'],
      ]) +
      '' +
      (stale
        ? '<p class="branch-warning" role="status">来源版本已变化。请回到当前需求或方案，建立新的本地分支表单。</p>'
        : '') +
      '</details><div class="branch-form-actions">' +
      b(
        form.frozenRevision === form.revision ? '本地预览版本已固定' : '固定本地表单版本',
        'branch-freeze:' + t.id + ':' + form.id,
        'btn',
        stale ? 'disabled' : '',
      ) +
      '<button type="button" class="btn primary" disabled title="dispatch.create/s' +
      'end 尚未接入宿主">发送给执行者</button></div><p class="branch-local-note">仅本地草稿：不创建 Ker' +
      'nel 表单、冻结基线、branch、dispatch、attempt、ACK 或 approval。</p></section>'
    );
  }
  function designStage(d, t, selected) {
    const requirements = d.requirements.filter((q) => t.requirementIds.includes(q.id));
    return (
      '<div class="task-stage-layout"><section>' +
      section('设计依据') +
      '<p class="task-stage-summary">确认需求、执行方案和验收映射，再将有来源的草稿交给执行阶段。</p>' +
      requirementRows(d, requirements) +
      '' +
      section('方案与取舍') +
      '' +
      planView(d, t, selected) +
      '' +
      branchFormView(d, t, selected) +
      '</section><aside class="attention-rail">' +
      section('阶段关联') +
      '' +
      associationView('design', t, d, selected) +
      '' +
      section('技术依赖') +
      '' +
      detailRows([
        ['模块', t.module],
        ['模块包版本', 'unknown'],
        ['表达方式', '仅模块依赖图表达技术关系'],
      ]) +
      '' +
      b('打开模块依赖图 →', 'module:' + t.module, 'btn') +
      '</aside></div>'
    );
  }
  const attemptPriority = {
    unknown: 0,
    interrupted: 1,
    cancel_pending: 2,
    running: 3,
    starting: 4,
    planned: 5,
    failed: 6,
    completed: 7,
    cancelled: 8,
  };
  function orderedAttempts(t) {
    return [...(t.attempts ?? [])].sort(
      (a, b) => (attemptPriority[a.status] ?? 9) - (attemptPriority[b.status] ?? 9),
    );
  }
  function branchTimeline(d, t, selected) {
    const forms = formsForTask(d, t, selected);
    return (
      '<section class="branch-timeline"><div class="section-title"><h2>分支时间线</h2><' +
      'span>事件顺序与执行窗口</span></div><p>此时间线只列本任务的本地表单草稿与执行尝试；模块依赖由项目模块视图单独表達。</p><di' +
      'v class="branch-lanes"><h3>分支表单草稿</h3>' +
      forms
        .map(
          (form) =>
            '<div class="branch-timeline-row"><button type="button" class="branch-timeli' +
            'ne-name" data-action="ws:branch-select:' +
            e(t.id) +
            ':' +
            e(form.id) +
            '"><strong>' +
            e(form.id) +
            ' · ' +
            e(form.title) +
            '</strong><small>' +
            e(form.planId) +
            '@' +
            e(form.planRevision) +
            ' · 本地 r' +
            form.revision +
            '</small></button><span class="branch-status">' +
            (form.frozenRevision === form.revision ? '本地已固定' : '未固定 · 未发送') +
            '</span><button type="button" class="btn" data-action="ws:tab:design">返回设计表单' +
            '</button></div>',
        )
        .join('') +
      '<h3>执行尝试</h3>' +
      (t.attempts.length
        ? orderedAttempts(t)
            .map(
              (a) =>
                '<div class="attempt-lane">' +
                b(
                  '<strong>' + e(a.id) + '</strong><small>' + e(a.plan) + ' · 分支对应关系 unknown</small>',
                  'attempt:' + t.id + ':' + a.id,
                  'attempt-name',
                ) +
                '<div class="attempt-track">' +
                b(
                  e(a.duration ?? '时间未知'),
                  'attempt:' + t.id + ':' + a.id,
                  'attempt-window ' + e(a.status),
                  'style="left:' + a.range[0] + '%;width:' + (a.range[1] - a.range[0]) + '%"',
                ) +
                '</div><div>' +
                tag(a.status) +
                '<br>' +
                tag(a.check) +
                '</div></div>',
            )
            .join('')
        : '<p class="muted">尚无已接线 attempt；固定本地表单不会启动执行。</p>') +
      '</div><div class="branch-timeline-foot">' +
      section('模块依赖') +
      '</div><p>任务分支的先后与并行关系不代表模块依赖；模块依赖图只在模块视图中读取。</p>' +
      b('查看模块依赖 →', 'module:' + t.module, 'btn') +
      '</section>'
    );
  }
  function executionStage(d, t, selected) {
    return (
      '<div class="task-stage-layout"><section><div class="next-step-line"><span c' +
      'lass="pulse-point"></span><strong>' +
      e(deriveNextAction(t, actionContext(d)).label) +
      '</strong></div>' +
      (t.attempts.some((a) => a.status === 'unknown')
        ? renderUnknownCards(t, { workflowAvailable: state.catalog?.workflow === true })
        : '') +
      '' +
      conversationTree(d, t) +
      branchTimeline(d, t, selected) +
      '' +
      (Array.isArray(t.timeline) && t.timeline.length ? renderTimeline(t) : '') +
      '</section><aside class="attention-rail">' +
      section('阶段关联') +
      '' +
      associationView('execution', t, d, selected) +
      '' +
      section('来源状态') +
      '' +
      detailRows([
        ['branch dispatch', '未接线'],
        ['host ACK', '未提供'],
        ['外部效果', readableStatus(t.delivery?.state)],
      ]) +
      '</aside></div>'
    );
  }
  function closeoutStage(d, t, selected) {
    const selection = t.selectedCandidate ?? 'unknown';
    return (
      '<div class="task-stage-layout"><section>' +
      section('收尾状态') +
      '' +
      detailRows([
        ['候选选择', selection],
        [
          '独立验收',
          (t.attempts ?? []).map((a) => '' + a.id + ': ' + readableStatus(a.check) + '').join(' · ') ||
            'unknown',
        ],
        ['人工审阅', readableStatus(t.approval?.state)],
        ['外部效果', readableStatus(t.delivery?.state)],
      ]) +
      '' +
      section('需求覆盖') +
      '' +
      requirementRows(
        d,
        d.requirements.filter((q) => t.requirementIds.includes(q.id)),
      ) +
      '' +
      section('证据与输出') +
      '' +
      evidenceView(t, d) +
      '' +
      (t.attempts.some((a) => a.status === 'unknown')
        ? '<div class="unknown-return"><strong>效果未知 · 保留原操作</strong><p>用原 attempt 与 op' +
          'eration ref 进入观察路径；不能用重新派发代替对账。</p>' +
          t.attempts
            .filter((a) => a.status === 'unknown')
            .map((a) => b('返回 ' + e(a.id) + ' 查看原操作', 'unknown-return:' + t.id + ':' + a.id, 'btn'))
            .join('') +
          '</div>'
        : '') +
      '</section><aside class="attention-rail">' +
      section('阶段关联') +
      '' +
      associationView('closeout', t, d, selected) +
      '' +
      section('任务模块') +
      '' +
      detailRows([
        ['模块', t.module],
        ['模块包版本', 'unknown'],
        ['技术关系', '请在模块依赖图查看'],
      ]) +
      '' +
      b('打开模块依赖图 →', 'module:' + t.module, 'btn') +
      '</aside></div>'
    );
  }
  function experienceView(t) {
    const entry = ui.experience[t.id];
    if (!entry && !state.preview && typeof options.query === 'function')
      Promise.resolve().then(() => loadExperience(t));
    return renderExperience(t, entry, { preview: state.preview });
  }
  function basisOf(task) {
    const reqs = (data()?.requirements ?? []).filter((q) => task.requirementIds?.includes(q.id)),
      versions = [...new Set(reqs.map((q) => q.revision))],
      plan = (data()?.plans ?? []).find((p) => p.id === (ui.planDrafts[task.id] ?? task.selectedPlan));
    return { requirement: versions.join('/') || 'unknown', plan: plan?.revision ?? 'unknown' };
  }
  function actionContext(d, extra = {}) {
    return {
      projectId: state.projectId,
      preview: state.preview,
      asOf: d?.asOf,
      capability,
      workflow: {
        available: state.preview ? false : state.catalog?.workflow === true,
        reason: state.preview ? '预览不写入内核' : '受信 workflow 服务未注入',
      },
      basisOf: (task) => basisOf(task),
      requirements: d?.requirements,
      plans: d?.plans,
      ...extra,
    };
  }
  function taskLineage(t) {
    const attempts = t.attempts ?? [],
      selected = t.selectedCandidate ?? 'unknown',
      planId = ui.planDrafts[t.id] ?? t.selectedPlan ?? '待选',
      approval = readableStatus(t.approval?.state ?? 'pending'),
      delivery = readableStatus(t.delivery?.state ?? 'unknown');
    const nodes = [
      ['1', '需求', (t.requirementIds?.length ?? 0) + ' 项'],
      ['2', '方案', planId],
      ['3', '表单', '本地草稿'],
      ['4', '派发', t.dispatch?.id ?? '未接线'],
      ['5', '尝试', attempts.length + ' 次'],
      ['6', '候选', selected],
      ['7', '人审', approval],
      ['8', '效果', delivery],
    ];
    const laneY = [64, 140, 216];
    return (
      '<section class="task-lineage task-hero-canvas hover-surface" aria-label="任务交接全链路"><div class="hero-canvas-head"><div><span class="eyebrow">INTERACTIVE TASK TOPOLOGY · 任务执行与交接全景画布</span><h2>' +
      e(t.title) +
      ' · 实时因果与分支拓扑</h2></div><span class="mono">点击任意节点在右侧 L3 检视器查看精确引用与 Codex 指令</span></div>' +
      '<svg class="task-topology-svg" viewBox="0 0 960 280" role="img" aria-label="任务全链路与分支拓扑图">' +
      '<defs><marker id="topo-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--kw-accent)"/></marker><marker id="topo-arrow-warn" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--kw-warn)"/></marker></defs>' +
      '<path class="topo-edge active" d="M162,140 L218,140" marker-end="url(#topo-arrow)"/>' +
      '<path class="topo-edge active" d="M366,140 L422,140" marker-end="url(#topo-arrow)"/>' +
      (attempts.length
        ? attempts
            .slice(0, 3)
            .map((a, idx) => {
              const y = laneY[idx] ?? 122;
              const isSelected = a.id === selected || a.check === 'passed';
              const isUnknown = a.status === 'unknown';
              return (
                '<path class="topo-edge ' +
                (isSelected ? 'active' : isUnknown ? 'warn' : 'muted') +
                '" d="M562,140 C588,140 588,' +
                y +
                ' 614,' +
                y +
                '" marker-end="url(#' +
                (isUnknown ? 'topo-arrow-warn' : 'topo-arrow') +
                ')"/>' +
                '<path class="topo-edge ' +
                (isSelected ? 'active' : 'muted') +
                '" d="M766,' +
                y +
                ' C790,' +
                y +
                ' 790,140 812,140" marker-end="url(#topo-arrow)"/>'
              );
            })
            .join('')
        : '<path class="topo-edge muted" d="M562,140 L812,140" marker-end="url(#topo-arrow)"/>') +
      '<g class="topo-node" data-action="ws:inspect:lineage:需求" transform="translate(24,99)"><rect width="138" height="82" rx="10"/><text x="14" y="24" class="topo-step">01 / REQUIREMENTS</text><text x="14" y="48" class="topo-title">需求基线 (' +
      (t.requirementIds?.length ?? 0) +
      '项)</text><text x="14" y="68" class="topo-sub">' +
      e((t.requirementIds ?? []).join(' · ') || '未绑定') +
      '</text></g>' +
      '<g class="topo-node" data-action="ws:inspect:lineage:方案" transform="translate(218,99)"><rect width="148" height="82" rx="10"/><text x="14" y="24" class="topo-step">02 / PLAN &amp; FORM</text><text x="14" y="48" class="topo-title">' +
      e(planId) +
      '</text><text x="14" y="68" class="topo-sub">任务 ' +
      e(t.id + '@' + t.revision) +
      '</text></g>' +
      '<g class="topo-node" data-action="ws:inspect:lineage:派发" transform="translate(422,99)"><rect width="140" height="82" rx="10"/><text x="14" y="24" class="topo-step">03 / DISPATCH</text><text x="14" y="48" class="topo-title">' +
      e(t.dispatch?.id ?? '本地表单草稿') +
      '</text><text x="14" y="68" class="topo-sub">模块 ' +
      e(t.module ?? 'unknown') +
      '</text></g>' +
      (attempts.length
        ? attempts
            .slice(0, 3)
            .map((a, idx) => {
              const y = (laneY[idx] ?? 122) - 28;
              const cls = a.check === 'passed' ? 'good' : a.status === 'unknown' ? 'warn' : 'bad';
              return (
                '<g class="topo-node topo-attempt ' +
                cls +
                '" data-action="ws:attempt:' +
                e(t.id) +
                ':' +
                e(a.id) +
                '" transform="translate(614,' +
                y +
                ')"><rect width="150" height="56" rx="9"/><text x="12" y="22" class="topo-title">' +
                e(a.id) +
                ' · ' +
                e(STATUS[a.status] ?? a.status) +
                '</text><text x="12" y="42" class="topo-sub">验收:' +
                e(STATUS[a.check] ?? a.check) +
                (a.status === 'unknown' ? ' (禁盲目重发)' : '') +
                '</text></g>'
              );
            })
            .join('')
        : '<g class="topo-node" transform="translate(614,110)"><rect width="150" height="60" rx="9"/><text x="12" y="34" class="topo-sub">尚无执行分支</text></g>') +
      '<g class="topo-node" data-action="ws:inspect:lineage:人审" transform="translate(812,99)"><rect width="124" height="82" rx="10"/><text x="12" y="24" class="topo-step">04 / DELIVERY</text><text x="12" y="48" class="topo-title">' +
      e(approval) +
      '</text><text x="12" y="68" class="topo-sub">效果:' +
      e(delivery) +
      '</text></g>' +
      '</svg>' +
      '<div class="lineage-pill-row">' +
      nodes
        .map(
          ([n, label, value], i) =>
            '<button type="button" class="lineage-step hover-surface ' +
            (i === nodes.length - 1 ? 'last' : '') +
            '" data-action="ws:inspect:lineage:' +
            e(label) +
            '"><span class="lineage-index">' +
            n +
            '</span><strong>' +
            e(label) +
            '</strong><small>' +
            e(value) +
            '</small></button>',
        )
        .join('') +
      '</div></section>'
    );
  }
  function agentBridgeBar(d, t) {
    const ref =
      '[kernel-ref: project=' +
      (state.projectId ?? 'unknown') +
      ' task=' +
      t.id +
      '@' +
      (t.revision ?? 'unknown') +
      ' plan=' +
      (ui.planDrafts[t.id] ?? t.selectedPlan ?? 'unknown') +
      ' as_of=#' +
      (d?.asOf ?? 'unknown') +
      ']';
    return (
      '<section class="agent-bridge-bar hover-surface" aria-label="原生对话协同桥接"><div class="agent-ref-pill"><span class="eyebrow">CODEX / HANNES BRIDGE</span><code class="mono">' +
      e(ref) +
      '</code></div><div class="agent-bridge-actions">' +
      b('复制精确引用', 'copy-ref:' + t.id, 'btn') +
      b('生成对话指令', 'agent-prompt:' + t.id, 'btn primary') +
      '</div></section>'
    );
  }
  function taskStatusStrip(t, action) {
    const facts = [
      [
        '执行',
        t.attempts?.some((a) => ['running', 'starting'].includes(a.status))
          ? '执行中'
          : t.attempts?.length
            ? '已有尝试'
            : '未开始',
      ],
      ['验收', t.attempts?.some((a) => a.check === 'passed') ? '通过' : '未知'],
      ['审批', readableStatus(t.approval?.state ?? 'pending')],
      ['外部效果', readableStatus(t.delivery?.state ?? 'unknown')],
    ];
    return (
      '<section class="task-status-strip"><div class="next-action-card hover-surface"><span class="eyebrow">NEXT ACTION</span><strong>' +
      e(action?.label ?? t.next ?? '状态未识别') +
      '</strong><small>' +
      e(action?.waitingOn ?? '等待方未知') +
      '</small></div><div class="status-capsules">' +
      facts
        .map(([label, value]) => '<span><small>' + label + '</small><strong>' + e(value) + '</strong></span>')
        .join('') +
      '</div><div class="basis-lock hover-surface"><span class="eyebrow">BASIS LOCK</span><strong>' +
      e(t.revision ?? 'unknown') +
      '</strong><small>' +
      e(t.module ?? '模块未知') +
      '</small></div></section>' +
      agentBridgeBar(data(), t)
    );
  }
  function conversationTree(d, t) {
    const c = conversationFor(d, t.conversationId),
      forms = formsForTask(d, t, ui.planDrafts[t.id] ?? t.selectedPlan),
      attempts = t.attempts ?? [];
    return (
      '<section class="causal-tree" aria-label="对话派发因果树"><div class="section-title"><h2>对话 → 派发 → 尝试 因果树</h2><span>发送意图与宿主 ACK 分离</span></div><div class="causal-nodes"><div class="causal-node hover-surface owner"><span class="causal-role">OWNER 主对话</span><strong>' +
      e(c?.title ?? t.conversationId ?? '未绑定对话') +
      '</strong><small>' +
      e(c?.id ?? 'unknown') +
      ' · 任务基线 ' +
      e(t.id) +
      '@' +
      e(t.revision) +
      '</small></div><div class="causal-arrow">→</div><div class="causal-node hover-surface dispatch"><span class="causal-role">DISPATCH 派发批次</span><strong>' +
      e(t.dispatch?.id ?? (forms[0]?.id ? forms[0].id + ' (本地草稿)' : '未建立批次')) +
      '</strong><small>发送意图：' +
      (forms[0]?.frozenRevision === forms[0]?.revision ? '本地已固定' : '草稿未发送') +
      ' · 宿主 ACK：未提供</small></div><div class="causal-arrow">→</div><div class="causal-node hover-surface branches"><span class="causal-role">ATTEMPTS 执行分支 (' +
      attempts.length +
      ')</span><div class="causal-branch-list">' +
      (attempts.length
        ? attempts
            .map((a) =>
              b(
                '<strong>' +
                  e(a.id) +
                  '</strong><small>' +
                  e(a.plan) +
                  ' · 执行 ' +
                  e(STATUS[a.status] ?? a.status) +
                  ' · 验收 ' +
                  e(STATUS[a.check] ?? a.check) +
                  '</small>',
                'attempt:' + t.id + ':' + a.id,
                'causal-branch ' + e(a.status),
              ),
            )
            .join('')
        : '<span class="muted">尚无已接线执行分支</span>') +
      '</div></div></div></section>'
    );
  }
  function candidateMatrix(d, t) {
    const attempts = t.attempts ?? [];
    if (!attempts.length) return '';
    const reqs = (d.requirements ?? []).filter((q) => t.requirementIds?.includes(q.id));
    return (
      '<section class="candidate-matrix hover-surface"><div class="section-title"><h2>同基线候选比较</h2><span>' +
      attempts.length +
      ' 个候选</span></div><div class="candidate-scroll"><table><thead><tr><th>验收项</th>' +
      attempts.map((a) => '<th>' + e(a.id) + '<small>' + e(a.status) + '</small></th>').join('') +
      '</tr></thead><tbody>' +
      reqs
        .map(
          (q) =>
            '<tr><th>' +
            e(q.id) +
            '<small>' +
            e(q.required ? '必需' : '可选') +
            '</small></th>' +
            attempts
              .map(
                (a) =>
                  '<td><button type="button" class="matrix-mark" data-action="ws:inspect:requirement:' +
                  e(q.id) +
                  '">' +
                  (a.check === 'passed' ? '✓' : a.check === 'failed' ? '✗' : a.check === 'unknown' ? '?' : '○') +
                  '</button></td>',
              )
              .join('') +
            '</tr>',
        )
        .join('') +
      '</tbody></table></div></section>'
    );
  }
  function closeoutCard(t) {
    const hasEvidence = Array.isArray(t.evidence) && t.evidence.length > 0;
    const deviations = [
      ['证据一致', hasEvidence, 'passed'],
      ['文档遗漏', false, 'warn'],
      ['实质偏差', t.status === 'failed', 'failed'],
      ['证据缺失', !hasEvidence, 'unknown'],
    ];
    const skillDims = [
      ['正确性', '2'],
      ['适用性', '2'],
      ['复用收益', '1'],
      ['可维护性', 'null'],
    ];
    return (
      '<section class="closeout-card hover-surface"><div class="section-title"><h2>收尾对账与可信人审</h2><span class="mono">' +
      e(t.approval?.snapshotId ?? t.approval?.snapshot_id ?? 'snapshot unknown') +
      '</span></div><div class="deviation-grid">' +
      deviations
        .map(
          ([label, ok, kind]) =>
            '<span class="' +
            kind +
            '"><strong>' +
            (ok ? '✓' : kind === 'failed' ? '✗' : '?') +
            '</strong>' +
            label +
            '</span>',
        )
        .join('') +
      '</div><div class="skill-observation" aria-label="Skill 四维观察"><span class="eyebrow">SKILL 4D OBSERVATION (0/1/2/null · 不设总分)</span><div class="skill-dims">' +
      skillDims.map(([k, v]) => '<span><small>' + k + '</small><strong class="mono">' + v + '</strong></span>').join('') +
      '</div></div><p class="muted">审批与外部效果保持独立；缺少证据时保留 unknown，不自动推断完成。</p></section>'
    );
  }
  function taskView(d, r) {
    const t = taskFor(d, r.id);
    if (!t) return empty('任务详情不可用');
    const c = conversationFor(d, t.conversationId),
      selected = ui.planDrafts[t.id] ?? t.selectedPlan,
      stage = stageFor(r.tab ?? 'design'),
      stages = [
        ['design', '设计'],
        ['execution', '分发执行'],
        ['closeout', '收尾'],
      ],
      prefix = 'task-' + t.id + '';
    const action = deriveNextAction(t, actionContext(d));
    const rail =
      '<div class="segmented nested-tabs task-stage-tabs" role="tablist" aria-labe' +
      'l="任务阶段">' +
      stages
        .map(([id, label]) =>
          b(
            label,
            'tab:' + id,
            '',
            'id="' +
              e(prefix + '-tab-' + id) +
              '" role="tab" data-task-stage="' +
              id +
              '" aria-selected="' +
              (stage === id) +
              '" aria-controls="' +
              e(prefix + '-panel-' + id) +
              '" tabindex="' +
              (stage === id ? '0' : '-1') +
              '"',
          ),
        )
        .join('') +
      '</div>';
    return (
      renderTaskHead(t, action, { asOf: d?.asOf, basisOf: basisOf }) +
      taskStatusStrip(t, action) +
      taskLineage(t) +
      '<p class=branch-warning role=status data-form-notice="' +
      e(t.id) +
      '" ' +
      (ui.formNotices[t.id] ? '' : 'hidden') +
      '>' +
      e(ui.formNotices[t.id] ?? '') +
      '</p>' +
      rail +
      stages
        .map(
          ([id]) =>
            '<section id="' +
            e(prefix + '-panel-' + id) +
            '" role="tabpanel" aria-labelledby="' +
            e(prefix + '-tab-' + id) +
            '" ' +
            (stage === id ? '' : 'hidden') +
            '>' +
            (stage !== id
              ? ''
              : id === 'design'
                ? designStage(d, t, selected)
                : id === 'execution'
                  ? executionStage(d, t, selected)
                  : closeoutStage(d, t, selected)) +
            '</section>',
        )
        .join('') +
      '<details class="task-secondary-fold" ' +
      (stage !== 'design' ? 'open' : '') +
      '><summary>同基线候选验收矩阵 · 收尾对账与 Skill 四维观察</summary>' +
      candidateMatrix(d, t) +
      closeoutCard(t) +
      '</details>' +
      '<details class="task-secondary-fold"><summary>相关经验（Skills / Errors / Knowledge）与底层 Workflow 控制</summary>' +
      experienceView(t) +
      workflow.view(t, d, wsHTML) +
      '</details>'
    );
  }
  function planView(d, t, selected) {
    const ps = d.plans.filter((p) => t.planIds.includes(p.id)),
      focus = ui.planFocus ?? selected ?? ps[0]?.id,
      p = ps.find((p) => p.id === focus);
    return (
      '<div class="plan-layout"><section><div class="plan-choices">' +
      ps
        .map((p) =>
          b(
            '<span class="plan-selector">' +
              (selected === p.id ? '●' : '○') +
              '</span><span><strong>' +
              e(p.title) +
              '</strong><small>' +
              e(p.kind) +
              ' · ' +
              e(p.revision) +
              '</small></span>' +
              (selected === p.id
                ? '<span class="selection-label">' +
                  (ui.planDrafts[t.id] ? '预览选择' : '已选基线') +
                  '</span>'
                : '<span>查看 →</span>') +
              '',
            'plan-focus:' + p.id,
            'plan-choice hover-surface ' + (focus === p.id ? 'focused' : ''),
            'aria-pressed="' + (focus === p.id) + '"',
          ),
        )
        .join('') +
      '</div>' +
      section('方案对照') +
      '' +
      table(
        ['比较项', ...ps.map((x) => e(x.title))],
        [
          ['执行范围', ...ps.map((x) => e(x.scope))],
          ['检查方式', ...ps.map((x) => e(x.checks))],
          ['外部依赖', ...ps.map((x) => (x.external ? '需要外部服务' : '无外部服务'))],
          ['输出预算', ...ps.map((x) => e(x.budget))],
          ['注意事项', ...ps.map((x) => e(x.risk))],
        ],
      ) +
      '</section><aside class="plan-inspector">' +
      (p
        ? '<span class="eyebrow">' +
          e(p.id) +
          ' / ' +
          e(p.revision) +
          '</span><h2>' +
          e(p.title) +
          '</h2><ol class="plan-steps">' +
          p.steps.map((x) => '<li>' + e(x) + '</li>').join('') +
          '</ol>' +
          detailRows([
            ['执行范围', p.scope],
            ['检查', p.checks],
            ['预算', p.budget],
          ]) +
          '' +
          b(
            selected === p.id ? '查看选择依据' : '选择此方案',
            'plan-select:' + t.id + ':' + p.id,
            'btn primary',
          ) +
          ''
        : empty('没有可比较方案')) +
      '</aside></div>'
    );
  }
  function evidenceView(t, d) {
    return t.evidence.length
      ? '<div class="evidence-header"><span>用途、结论与来源</span><span>' +
          t.evidence.length +
          ' 项</span></div>' +
          t.evidence
            .map((x) => {
              const info = evidenceSummaryFor(x, t, d);
              return (
                renderEvidenceCard({
                  title: '' + info.purpose + ' · ' + x + '',
                  conclusion: info.conclusion,
                  source:
                    '' + info.taskRef + ' · attempt ' + info.attemptRef + ' · digest ' + info.digest + '',
                  state: info.attemptRef === 'unknown' ? 'unknown' : 'recorded',
                  readAtSeq: d?.asOf,
                  currentSeq: d?.asOf,
                  next: '保持不变；原始字节由 evidence.read 提供',
                  technical:
                    'artifact ' + x + ' · requirement ' + (info.requirementRefs.join(',') || 'unknown') + '',
                }) + b('查看记录', 'evidence:' + t.id + ':' + x, 'text-button')
              );
            })
            .join('') +
          '<div class="review-inline"><div><strong>' +
          (t.status === 'human' ? '候选检查与人工审阅分别记录' : '证据保留在来源尝试') +
          '</strong><small>缺少 attempt、digest 或验收映射时保留 unknown。</small></div>' +
          b('查看交付与审阅 →', 'navigate:delivery', 'btn') +
          '</div>'
      : empty('尚无交付证据');
  }
  function attemptView(d, r) {
    const t = taskFor(d, r.taskId),
      a = t?.attempts.find((a) => a.id === r.id);
    if (!a) return empty('尝试详情不可用');
    return (
      head('ATTEMPT', a.id, t.title, tag(a.status)) +
      tabs(
        [
          ['overview', '执行详情'],
          ['evidence', '证据'],
          ['checks', '独立验收'],
        ],
        r.tab ?? 'overview',
      ) +
      (r.tab === 'evidence'
        ? evidenceView(t, d)
        : r.tab === 'checks'
          ? requirementRows(
              d,
              d.requirements.filter((q) => t.requirementIds.includes(q.id)),
            )
          : detailRows([
              ['固定方案', a.plan],
              ['任务版本', t.revision],
              ['执行结果', STATUS[a.status]],
              ['独立验收', STATUS[a.check]],
              ['来源 branch', 'unknown'],
              ['耗时', a.duration ?? '未知'],
              ['费用', '未知'],
              ['后续', a.status === 'unknown' ? '读取原回执，不自动重试' : t.next],
            ]))
    );
  }
  function associationView(stage, t, d, selected) {
    const plan = d.plans.find((item) => item.id === selected),
      rows = [];
    if (stage === 'design' || stage === 'closeout')
      rows.push(['用户画像', '来源 unknown；本轮偏好只在会话内生效，不写入画像', 'knowledge']);
    const exp = ui.experience[t.id],
      ready = exp?.status === 'ready';
    const expCount = (kind) =>
      ready
        ? '' +
          ((kind === 'knowledge' ? exp.knowledge?.data?.hits : exp.semantic?.data?.records)?.filter(
            (item) => kind === 'knowledge' || item.record_type === kind,
          ).length ?? 0) +
          ' 条（见相关经验）'
        : '见本页「相关经验」；未读取前 unknown';
    rows.push(['Skill', expCount('skill'), 'skills']);
    rows.push(['Error', expCount('error'), 'errors']);
    if (stage !== 'execution') rows.push(['Knowledge', expCount('knowledge'), 'knowledge']);
    rows.push([
      'Version',
      '' +
        t.id +
        '@' +
        t.revision +
        ' · ' +
        (plan ? '' + plan.id + '@' + plan.revision + '' : '方案来源 unknown') +
        '',
      'versions',
    ]);
    rows.push(['Module package', '' + (t.module ?? 'unknown') + ' · package version unknown', 'module']);
    return (
      '<dl class="task-associations">' +
      rows
        .map(
          ([label, value, target]) =>
            '<div><dt>' +
            e(label) +
            '</dt><dd><span>' +
            e(value) +
            '</span>' +
            (target === 'module'
              ? b('查看技术关系 →', 'module:' + e(t.module), 'association-link')
              : b('打开 →', 'navigate:' + target, 'association-link')) +
            '</dd></div>',
        )
        .join('') +
      '</dl>'
    );
  }
  return { taskView, attemptView, evidenceView, requirementRows };
}
