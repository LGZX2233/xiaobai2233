import { wsHTML } from '../ui/workspace-html.js';

import { libraryView } from '../workspace-library.js';
/** Render the existing knowledge surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('knowledge');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return libraryView(ui, 'knowledge', wsHTML);
}
