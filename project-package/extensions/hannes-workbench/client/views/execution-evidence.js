/** Render the existing execution-evidence surface with injected readers. */
export function render(ctx) {
  return ctx.executionEvidenceView(ctx.workspace.snapshot(), {
    taskId: ctx.state.cognitiveTaskId,
    leftPlanId: ctx.state.cognitiveLeftPlanId,
    rightPlanId: ctx.state.cognitiveRightPlanId,
    requestedAsOf: ctx.state.asOf,
  });
}
