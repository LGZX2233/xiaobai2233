import { wsHTML } from '../ui/workspace-html.js';
import { scopedWorkView } from '../workspace-evidence.js';

/** Render the existing compare surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('compare');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return scopedWorkView(ui, d, 'compare', wsHTML);
}
