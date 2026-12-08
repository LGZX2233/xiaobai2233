import { empty } from '../ui/shell-html.js';

import { renderBoard } from '../inbox-board.js';

export function render(ctx) {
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
  function boardView() {
    const snapshot = workspace.snapshot(),
      project = snapshot.data;
    if (!project && (state.preview || snapshot.workspaceRead?.status === 'idle' || state.workspace?.loading))
      return (
        title('看板 / 待我决定', '读取项目事实后，按等待方分列。') +
        empty('正在读取项目事实', '工作空间与资料分别读取；本页不回退示例数据。')
      );
    return renderBoard({
      project: project ?? { tasks: [] },
      ctx: boardContext(project, snapshot),
      binding: boardBinding(),
      filter: state.boardFilter,
    });
  }
  return boardView();
}
