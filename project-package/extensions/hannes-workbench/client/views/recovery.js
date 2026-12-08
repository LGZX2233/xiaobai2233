import { wsHTML } from '../ui/workspace-html.js';

import { recoveryView } from '../workspace-library.js';
/** Render the existing recovery surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('recovery');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return recoveryView(d, wsHTML);
}
