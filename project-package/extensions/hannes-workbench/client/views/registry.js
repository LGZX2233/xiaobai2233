import { renderWorkspace as errorsWorkspace } from './errors.js';
import { renderWorkspace as knowledgeWorkspace } from './knowledge.js';
import { renderWorkspace as skillsWorkspace } from './skills.js';
import { renderWorkspace as executionWorkspace } from './execution.js';
import { renderWorkspace as dispatchWorkspace } from './dispatch.js';
import { renderWorkspace as traceWorkspace } from './trace.js';
import { renderWorkspace as outputsWorkspace } from './outputs.js';
import { renderWorkspace as deliveryWorkspace } from './delivery.js';
import { renderWorkspace as compareWorkspace } from './compare.js';
import { renderWorkspace as recoveryWorkspace } from './recovery.js';
import { renderWorkspace as versionsWorkspace } from './versions.js';
import { renderWorkspace as requirementsWorkspace } from './requirements.js';
import { renderWorkspace as conversationsWorkspace } from './conversations.js';
import { renderWorkspace as overviewWorkspace } from './overview.js';
import { render as boardView } from './board.js';
import { render as tasksView } from './tasks.js';
import { render as conversationsView } from './conversations.js';
import { render as dispatchView } from './dispatch.js';
import { render as executionView } from './execution.js';
import { render as compareView } from './compare.js';
import { render as deliveryView } from './delivery.js';
import { render as current_basisView } from './current-basis.js';
import { render as execution_evidenceView } from './execution-evidence.js';
import { render as overviewView } from './overview.js';
import { render as recordsView } from './records.js';
import { render as modulesView } from './modules.js';
import { render as requirementsView } from './requirements.js';
import { render as versionsView } from './versions.js';
import { render as contextView } from './context.js';
import { render as skillsView } from './skills.js';
import { render as knowledgeView } from './knowledge.js';
import { render as errorsView } from './errors.js';
import { render as capabilitiesView } from './capabilities.js';
import { render as conversationView } from './conversation.js';
import { render as lifecycleView } from './lifecycle.js';
import { render as outputsView } from './outputs.js';
import { render as traceView } from './trace.js';
import { render as eventsView } from './events.js';
import { render as recoveryView } from './recovery.js';

export const VIEW_REGISTRY = Object.freeze(
  [
    {
      ...{ id: 'board', nav: 'board', label: '看板 / 待我决定', query: null, capability: null },
      render: boardView,
    },
    { ...{ id: 'tasks', nav: 'tasks', label: '任务列表', query: null, capability: null }, render: tasksView },
    {
      ...{ id: 'conversations', nav: 'tasks', label: '对话工作', query: null, capability: null },
      render: conversationsView,
      workspaceRender: conversationsWorkspace,
    },
    {
      ...{
        id: 'dispatch',
        nav: 'tasks',
        label: '方案与派发',
        query: null,
        capability: 'dispatch.plan_select',
      },
      render: dispatchView,
      workspaceRender: dispatchWorkspace,
    },
    {
      ...{ id: 'execution', nav: 'tasks', label: '尝试与验收', query: 'attempts.compare', capability: null },
      render: executionView,
      workspaceRender: executionWorkspace,
    },
    {
      ...{ id: 'compare', nav: 'tasks', label: '候选比较', query: 'attempts.compare', capability: null },
      render: compareView,
      workspaceRender: compareWorkspace,
    },
    {
      ...{
        id: 'delivery',
        nav: 'tasks',
        label: '交付与审阅',
        query: 'approvals.queue',
        capability: 'delivery.human_review',
      },
      render: deliveryView,
      workspaceRender: deliveryWorkspace,
    },
    {
      ...{ id: 'current-basis', nav: 'tasks', label: '当前依据 / 架构影响', query: null, capability: null },
      render: current_basisView,
    },
    {
      ...{
        id: 'execution-evidence',
        nav: 'tasks',
        label: '执行证据 / 方案差异',
        query: null,
        capability: null,
      },
      render: execution_evidenceView,
    },
    {
      ...{ id: 'overview', nav: 'project', label: '项目总览', query: 'project.overview', capability: null },
      render: overviewView,
      workspaceRender: overviewWorkspace,
    },
    {
      ...{
        id: 'records',
        nav: 'project',
        label: '项目记录（L0/L1）',
        query: null,
        capability: 'records.reader',
      },
      render: recordsView,
    },
    {
      ...{ id: 'modules', nav: 'project', label: '模块关系', query: null, capability: null },
      render: modulesView,
    },
    {
      ...{
        id: 'requirements',
        nav: 'project',
        label: '总需求与约束',
        query: 'requirements.coverage',
        capability: null,
      },
      render: requirementsView,
      workspaceRender: requirementsWorkspace,
    },
    {
      ...{
        id: 'versions',
        nav: 'project',
        label: '资料与版本',
        query: 'project.timeline',
        capability: 'version.restore_draft',
      },
      render: versionsView,
      workspaceRender: versionsWorkspace,
    },
    {
      ...{ id: 'context', nav: 'experience', label: '上下文装配', query: null, capability: null },
      render: contextView,
    },
    {
      ...{ id: 'skills', nav: 'experience', label: '技能库', query: null, capability: null },
      render: skillsView,
      workspaceRender: skillsWorkspace,
    },
    {
      ...{ id: 'knowledge', nav: 'experience', label: '知识与方法', query: null, capability: 'knowledge' },
      render: knowledgeView,
      workspaceRender: knowledgeWorkspace,
    },
    {
      ...{ id: 'errors', nav: 'experience', label: '错误库', query: null, capability: null },
      render: errorsView,
      workspaceRender: errorsWorkspace,
    },
    {
      ...{
        id: 'capabilities',
        nav: 'admin',
        label: '能力与环境',
        query: 'environment.report',
        capability: null,
      },
      render: capabilitiesView,
    },
    {
      ...{
        id: 'conversation',
        nav: 'admin',
        label: '对话控制',
        query: null,
        capability: 'conversation.gates',
      },
      render: conversationView,
    },
    {
      ...{
        id: 'lifecycle',
        nav: 'admin',
        label: '生命周期记录',
        query: null,
        capability: 'lifecycle.records',
      },
      render: lifecycleView,
    },
    {
      ...{ id: 'outputs', nav: 'admin', label: '制品与归档', query: null, capability: null },
      render: outputsView,
      workspaceRender: outputsWorkspace,
    },
    {
      ...{ id: 'trace', nav: 'admin', label: '证据追溯', query: null, capability: null },
      render: traceView,
      workspaceRender: traceWorkspace,
    },
    {
      ...{ id: 'events', nav: 'admin', label: '事件与来源', query: 'events.read', capability: null },
      render: eventsView,
    },
    {
      ...{
        id: 'recovery',
        nav: 'admin',
        label: '备份与恢复',
        query: null,
        capability: 'recovery.isolation_copy',
      },
      render: recoveryView,
      workspaceRender: recoveryWorkspace,
    },
  ].map(Object.freeze),
);

export const NAVIGATION = Object.freeze(
  [
    { id: 'board', label: '看板' },
    { id: 'tasks', label: '任务' },
    { id: 'project', label: '项目' },
    { id: 'experience', label: '经验' },
    { id: 'admin', label: '管理' },
  ].map(Object.freeze),
);
export const VIEW_BY_ID = Object.freeze(Object.fromEntries(VIEW_REGISTRY.map((v) => [v.id, v])));
export const GROUPS = Object.freeze(
  NAVIGATION.map((n) => ({
    ...n,
    items: VIEW_REGISTRY.filter((v) => v.nav === n.id).map((v) => [v.id, v.label]),
  })),
);
export const LABELS = Object.freeze(Object.fromEntries(VIEW_REGISTRY.map((v) => [v.id, v.label])));
export const QUERY_BY_VIEW = Object.freeze(
  Object.fromEntries(VIEW_REGISTRY.filter((v) => v.query).map((v) => [v.id, v.query])),
);
/** Resolve legacy state.view and hash links to their current section. */
export function resolveView(value) {
  let id;
  try {
    id = decodeURIComponent(
      String(value ?? 'board')
        .replace(/^#(?:view=)?/, '')
        .replace(/^navigate:/, ''),
    );
  } catch {
    return null;
  }
  const view = VIEW_BY_ID[id] ?? VIEW_REGISTRY.find((v) => v.nav === id);
  return view ? { id: view.id, nav: view.nav, label: view.label, view } : null;
}
export function renderRegisteredView(id, ctx) {
  return resolveView(id)?.view.render(ctx) ?? ctx.unavailable('视图未登记');
}
export function renderSectionNavigation(id, button) {
  const route = resolveView(id),
    group = GROUPS.find((g) => g.id === route?.nav);
  if (!group || group.items.length < 2) return '';
  return (
    '<nav class="tabs-inline section-navigation" aria-label="' +
    group.label +
    '分区">' +
    group.items
      .map(([key, label]) =>
        button(
          label,
          'navigate:' + key,
          'class="text-button" ' + (key === route.id ? 'aria-current="page"' : ''),
        ),
      )
      .join('') +
    '</nav>'
  );
}
