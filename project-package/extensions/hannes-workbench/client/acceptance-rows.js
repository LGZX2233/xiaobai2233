// Both task surfaces project the same immutable checker result at the view watermark.
export function acceptanceRow(asOf, check, result) {
  return {
    asOf, taskRef: check.taskRef, attemptRef: check.attemptRef, checkRef: check.objectRef,
    acceptanceRef: check.acceptanceRef, packetRef: check.packetRef, itemId: result.id,
    sampleId: result.sampleId ?? null, sampleRef: result.sampleRef ?? null,
    checkerVersion: check.checkerVersion ?? null, expected: result.expected ?? null,
    observed: result.observed ?? null, evidenceRefs: result.evidenceRefs ?? [],
    status: result.status, sourceState: check.sourceState,
  };
}

export function acceptanceObservation(row, escape) {
  const value = input => input == null ? '记录未提供' : escape(String(input));
  return `<dl class="execution-observation">
    <div><dt>预期</dt><dd>${value(row.expected)}</dd></div>
    <div><dt>实际观察</dt><dd>${value(row.observed)}</dd></div>
  </dl>`;
}
