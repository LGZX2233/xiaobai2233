"""Bounded, read-only skill/error semantic-record lookup (backend-gaps G10).

Status: experimental, additive 1.1.0. The write side stays with the canonical
external owner (trusted import / human curation); this query only reads facts
already recorded in the project ledger. Matching is exact ``task_id``
equality plus an explicit "unbound" bucket — no score, no ranking and no
inferred relevance is produced here.
"""

from __future__ import annotations

from typing import Any, Mapping

from ...contracts import ObjectRef
from ...contracts.errors import KernelError, invalid_input, reference_not_found
from ...data.queries.watermarks import ReadEnvelope
from ...data.store.privacy import semantic_scope_visible
from .models import OBJECT_TYPE

_RECORD_TYPES = ("skill", "error")
_MATCH_REASONS = {
    "task_match": "record is bound to the requested task",
    "task_unbound": "record is not bound to any task (project-scoped observation)",
    "no_task_filter": "no task filter was requested; project-scoped records are listed",
}
_SCAN_LIMIT = 1000


def skills_relevant(records, scope, payload: Mapping[str, Any], *, as_of_seq: int) -> dict[str, Any]:
    """Return skill/error semantic records relevant to one optional task ref."""

    from ..security import require_scope

    require_scope(records.store, scope, "project.read")
    if not isinstance(payload, Mapping) or set(payload) - {"task_ref", "record_types", "limit"}:
        raise KernelError(
            invalid_input("skills.relevant payload allows only task_ref, record_types and limit")
        )
    record_types = payload.get("record_types", list(_RECORD_TYPES))
    if (
        not isinstance(record_types, list)
        or not record_types
        or any(item not in _RECORD_TYPES for item in record_types)
    ):
        raise KernelError(
            invalid_input(f"record_types must be a nonempty subset of {list(_RECORD_TYPES)}")
        )
    limit = payload.get("limit", 50)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 200:
        raise KernelError(invalid_input("skills.relevant limit must be between 1 and 200"))

    bound = ReadEnvelope(
        records.store.conn, records.store.project_id, records.store.store_id
    ).resolve_as_of(as_of_seq)
    task_id: str | None = None
    task_ref_raw = payload.get("task_ref")
    if task_ref_raw is not None:
        try:
            task_ref = ObjectRef.from_dict(task_ref_raw)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input("task_ref is not a valid object reference")) from exc
        if task_ref.project_id != records.store.project_id or task_ref.object_type != "task":
            raise KernelError(invalid_input("task_ref must reference a local task"))
        head = records.store.get_head("task", task_ref.object_id, "current", as_of_seq=bound)
        if head is None or records.store.get_revision(task_ref, as_of_seq=bound) is None:
            raise KernelError(reference_not_found("task reference is not present at the requested watermark"))
        task_id = task_ref.object_id

    selected: list[dict[str, Any]] = []
    scanned = 0
    truncated = False
    for row in records.queries.latest_revisions(OBJECT_TYPE, as_of_seq=bound):
        body = row["payload"]
        if not semantic_scope_visible(body, scope.session_id):
            continue
        scanned += 1
        if scanned > _SCAN_LIMIT:
            truncated = True
            break
        if body.get("record_type") not in record_types:
            continue
        body_task = body.get("task_id")
        if task_id is None:
            reason = "no_task_filter"
        elif body_task == task_id:
            reason = "task_match"
        elif body_task is None:
            reason = "task_unbound"
        else:
            continue
        selected.append(
            {
                "ref": {
                    "project_id": records.store.project_id,
                    "object_type": OBJECT_TYPE,
                    "object_id": row["object_id"],
                    "revision_id": row["revision_id"],
                },
                "digest": row["digest"],
                "recorded_seq": str(row["commit_seq"]),
                "record_type": body["record_type"],
                "title": body.get("title", ""),
                "status": body.get("status"),
                "task_id": body_task,
                "match_reason": reason,
                "reason_text": _MATCH_REASONS[reason],
                "unknowns": list(body.get("unknowns", ())),
            }
        )
        if len(selected) >= limit:
            break
    # Matched task records first, then unbound, then unfiltered; each group
    # keeps ledger order. Ordering is presentation only, never a score.
    rank = {"task_match": 0, "no_task_filter": 1, "task_unbound": 2}
    selected.sort(key=lambda item: rank[item["match_reason"]])
    return {
        "schema": "skills.relevant/1",
        "project_id": records.store.project_id,
        "task_id": task_id,
        "record_types": list(record_types),
        "records": selected,
        "coverage": {
            "limit": limit,
            "scanned": scanned,
            "scan_capped": truncated,
            "note": "Bounded read over semantic_record heads; absence of a record is unknown, never a score",
        },
    }


__all__ = ["skills_relevant"]
