import { empty } from '../ui/shell-html.js';
import { deriveNextAction } from '../next-action.js';
import { renderTaskList } from '../inbox-board.js';

export function render(ctx) {
  if (typeof ctx.workspace.hasRoute === 'function' && ctx.workspace.hasRoute()) return ctx.workspace.view('conversations');
  const {
    state,
    workspace,
    title,
    unavailable,
    sampleOnly,
    projectionRange,
    rawData,
    capability,
    capabilityCatalog,
    SCENARIOS,
    boardContext,
    boardBinding,
  } = ctx;
  function tasksView() {
    const snapshot = workspace.snapshot(),
      project = snapshot.data;
    if (!project)
      return (
        title('任务列表', '每个任务一行：阶段、阻塞、未知数与最后变化。') +
        empty('任务尚未接入', '宿主提供 project 工作空间后显示；不回退示例数据。')
      );
    const ctx = boardContext(project, snapshot);
    return (
      title('任务列表', '每个任务一行：阶段、阻塞、未知数与最后变化。') +
      renderTaskList({ project, ctx: { derive: (task) => deriveNextAction(task, ctx) } })
    );
  }
  return tasksView();
}
