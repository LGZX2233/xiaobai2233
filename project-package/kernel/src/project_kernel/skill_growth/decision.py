"""Reproducible promotion / suspension decisions over coverage and invariants.

A decision is not a score. It names the assessments it used, the gaps it did not
cover, and the invariants that were machine-checked, so the same basis yields
the same verdict.
"""
from __future__ import annotations

from typing import Any, Iterable, Mapping, Sequence

from .rubric import DIMENSIONS

INVARIANTS = (
    "no_open_zero_correctness",
    "min_independent_requests",
    "scope_covered_or_declared",
    "sources_fresh",
    "rubric_current",
    "counterexample_disposition",
    "evidence_resolvable",
)
DECISIONS = ("active", "review_required", "suspended", "retired")
MIN_REQUESTS = 3


def _zeros(assessments: Iterable[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    found = []
    for item in assessments:
        for dimension in DIMENSIONS:
            entry = (item.get("dimensions") or {}).get(dimension)
            if isinstance(entry, Mapping) and entry.get("score") == 0:
                found.append(item)
                break
    return found


def evaluate(
    assessments: Sequence[Mapping[str, Any]],
    coverage: Mapping[str, Mapping[str, Any]],
    *,
    scope_items: Sequence[str],
    covered_scope: Sequence[str],
    uncovered_scope: Sequence[str],
    stale_reasons: Sequence[str],
    current_rubric: Mapping[str, str],
    evidence_resolvable: bool = True,
) -> list[dict[str, Any]]:
    zero_rows = _zeros(assessments)
    open_zero = any(
        (item.get("failure") or {}).get("attributable_to") in {None, "method"} for item in zero_rows
    )
    attributed = all(
        isinstance(item.get("failure"), Mapping)
        and item["failure"].get("class") in {"method_defect", "scope_mismatch", "stale_assumption", "caller_misuse"}
        and item["failure"].get("attributable_to") in {"method", "caller", "environment", "unknown"}
        for item in zero_rows
    )
    requests = max((int(value.get("independent_requests", 0)) for value in coverage.values()), default=0)
    missing = [item for item in scope_items if item not in covered_scope and item not in uncovered_scope]
    rubric_ok = all(
        (item.get("rubric") or {}).get("version") == current_rubric.get("version")
        and (item.get("rubric") or {}).get("digest") == current_rubric.get("digest")
        for item in assessments
    ) and bool(assessments)

    def result(identifier: str, ok: bool, note: str) -> dict[str, Any]:
        return {"id": identifier, "result": bool(ok), "note": note}

    return [
        result("no_open_zero_correctness", not open_zero, f"{len(zero_rows)} 个零分观察，其中未归属的为 {int(open_zero)}"),
        result("min_independent_requests", requests >= MIN_REQUESTS, f"独立请求 {requests}（下限 {MIN_REQUESTS}）"),
        result("scope_covered_or_declared", not missing, "未处理的范围项：" + ("、".join(missing) if missing else "无")),
        result("sources_fresh", not stale_reasons, "stale：" + ("、".join(stale_reasons) if stale_reasons else "无")),
        result("rubric_current", rubric_ok, "全部 basis 使用当前 rubric" if rubric_ok else "存在旧 rubric 或空 basis"),
        result("counterexample_disposition", attributed, f"{len(zero_rows)} 个零分观察均带归因"),
        result("evidence_resolvable", evidence_resolvable, "证据可由 resolver 重解析" if evidence_resolvable else "存在不可重解析证据"),
    ]


def cap(invariants: Iterable[Mapping[str, Any]]) -> str:
    """Highest decision the invariants allow."""
    failed = {item["id"] for item in invariants if item["result"] is False}
    if failed & {"no_open_zero_correctness", "counterexample_disposition"}:
        return "suspended"
    if failed:
        return "review_required"
    return "active"


def build(
    *,
    decision_id: str,
    subject: Mapping[str, Any],
    rubric: Mapping[str, str],
    assessments: Sequence[str],
    counterexamples: Sequence[str],
    uncovered_scope: Sequence[str],
    coverage: Mapping[str, Mapping[str, Any]],
    invariants: Sequence[Mapping[str, Any]],
    decision: str,
    rationale: str,
    decided_by: Mapping[str, str],
    decided_at: str,
    review_after: str | None,
) -> dict[str, Any]:
    if decision not in DECISIONS:
        raise ValueError("unknown decision")
    if decided_by.get("kind") != "human":
        raise ValueError("a promotion decision requires a human decision maker")
    allowed = cap(invariants)
    if DECISIONS.index(decision) < DECISIONS.index(allowed):
        raise ValueError(f"invariants cap this decision at {allowed}")
    if decision == "active" and not review_after:
        raise ValueError("active requires review_after")
    if decision == "active":
        failed = [item["id"] for item in invariants if item["result"] is not True]
        if failed:
            raise ValueError("active requires every invariant to hold")
    return {
        "schema": "skill_promotion_decision.v1",
        "decision_id": decision_id,
        "subject": dict(subject),
        "rubric": dict(rubric),
        "basis": {
            "assessments": list(assessments),
            "counterexamples": list(counterexamples),
            "uncovered_scope": list(uncovered_scope),
        },
        "coverage": {dimension: dict(coverage[dimension]) for dimension in DIMENSIONS},
        "invariants": [dict(item) for item in invariants],
        "decision": decision,
        "rationale": rationale,
        "decided_by": dict(decided_by),
        "decided_at": decided_at,
        **({"review_after": review_after} if review_after else {}),
    }
