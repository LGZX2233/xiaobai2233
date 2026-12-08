/** Render the existing current-basis surface with injected readers. */
export function render(ctx) {
  return ctx.currentBasisView(ctx.workspace.snapshot(), ctx.state.catalog, {
    taskId: ctx.state.cognitiveTaskId,
    requestedAsOf: ctx.state.asOf,
  });
}
