import { wsHTML } from '../ui/workspace-html.js';

import { libraryView } from '../workspace-library.js';
/** Render the existing errors surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('errors');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return libraryView(ui, 'error', wsHTML);
}
