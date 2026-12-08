import { wsHTML } from '../ui/workspace-html.js';

import { versionView } from '../workspace-library.js';
/** Render the existing versions surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('versions');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return versionView(ui, d, wsHTML);
}
