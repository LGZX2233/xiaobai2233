/** Render the existing execution surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('execution');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return workIndex(d, 'attempts');
}
