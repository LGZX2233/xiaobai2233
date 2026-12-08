"""Coverage and partial order: compare versions without inventing a total score."""
from __future__ import annotations

from typing import Any, Iterable, Mapping

from .rubric import DIMENSIONS


def _score(dim: Mapping[str, Any] | None) -> int | None:
    if not isinstance(dim, Mapping):
        return None
    value = dim.get("score")
    return value if value in (0, 1, 2) else None


def aggregate(assessments: Iterable[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """Per-dimension coverage over the assessments of one exact version."""
    rows = list(assessments)
    coverage: dict[str, dict[str, Any]] = {}
    request_ids = set()
    for item in rows:
        unit = item.get("unit") or {}
        request_id = unit.get("request_id")
        if isinstance(request_id, str) and request_id:
            request_ids.add(request_id)
    for dimension in DIMENSIONS:
        scores = [_score((item.get("dimensions") or {}).get(dimension)) for item in rows]
        scored = [value for value in scores if value is not None]
        reasons = sorted(
            {
                (item.get("dimensions") or {}).get(dimension, {}).get("null_reason")
                for item in rows
                if _score((item.get("dimensions") or {}).get(dimension)) is None
                and isinstance((item.get("dimensions") or {}).get(dimension, {}), Mapping)
                and (item.get("dimensions") or {}).get(dimension, {}).get("null_reason")
            }
        )
        coverage[dimension] = {
            "best": max(scored) if scored else None,
            "independent_requests": len(request_ids),
            "counterexamples": sum(1 for value in scored if value == 0),
            "null_reasons": reasons,
        }
    return coverage


def _covers(a: int | None, b: int | None) -> bool:
    """a is at least as strong as b.

    Unknown on both sides is a tie, not a win; a known value never loses to an
    unknown one.
    """
    if b is None:
        return True
    return a is not None and a >= b


def dominates(a: Mapping[str, Mapping[str, Any]], b: Mapping[str, Mapping[str, Any]]) -> bool:
    """True when every dimension of *a* is at least as strong as *b*."""
    for dimension in DIMENSIONS:
        left, right = a.get(dimension, {}), b.get(dimension, {})
        if not _covers(left.get("best"), right.get("best")):
            return False
        if int(left.get("independent_requests", 0)) < int(right.get("independent_requests", 0)):
            return False
        if int(left.get("counterexamples", 0)) > int(right.get("counterexamples", 0)):
            return False
    return True


def compare(a: Mapping[str, Mapping[str, Any]], b: Mapping[str, Mapping[str, Any]]) -> str:
    """Return 'a', 'b', 'equal' or 'undecided'. Never forces a winner."""
    a_wins, b_wins = dominates(a, b), dominates(b, a)
    if a_wins and b_wins:
        return "equal"
    if a_wins:
        return "a"
    if b_wins:
        return "b"
    return "undecided"
