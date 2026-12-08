/** Render the existing conversations surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('conversations');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return listView(d);
}
