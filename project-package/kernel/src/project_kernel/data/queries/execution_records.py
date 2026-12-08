"""Read-only listing of execution-flow and module adoption records (R5).

The v1.1 query ``execution.records`` is the execution-record query entry that
fix-plan R5 planned in the same batch as the module surface (hand-off 联动一):
the adoption-domain records were previously reachable only through generic
timeline/events reads, with no dedicated entry that knows the record kinds.

Read-only and bounded: it lists visible heads of the adoption-domain record
types with a bounded summary (status / adoption_kind / refs / digests), never
full payload bodies — ``records.get`` remains the exact-body entry. ``as_of_seq``
fixes both the members and their head versions at the watermark; unknown record
types are rejected instead of silently returning an empty list.
"""

from __future__ import annotations

from typing import Any

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input

EXECUTION_RECORD_TYPES: tuple[str, ...] = (
    "execution_flow_comparison",
    "execution_flow_adoption_proposal",
    "execution_flow_adoption",
    "execution_flow_branch_task_form",
    "execution_flow_dispatch_batch",
    "execution_flow_dispatch_branch",
    "module_adoption_proposal",
    "module_adoption_approval",
    "module_adoption",
)
_DEFAULT_LIMIT = 100
_MAX_LIMIT = 500
_SUMMARY_FIELDS = (
    "status",
    "adoption_kind",
    "proposal_id",
    "proposal_ref",
    "approval_ref",
    "module_ref",
    "module_id",
    "snapshot_digest",
    "assessment_digest",
    "human_principal",
    "decided_by",
    "error_type",
    "ranking",
    "comparison_id",
    "form_id",
    "branch_id",
    "batch_id",
    "goal",
    "send_status",
    "send_key",
    "created_by",
    "owner_principal",
)


def _summary(payload: dict[str, Any]) -> dict[str, Any]:
    summary = {key: payload[key] for key in _SUMMARY_FIELDS if key in payload}
    # Bounded: drop any accidental non-scalar ref payloads beyond the allowlist.
    return {
        key: value
        for key, value in summary.items()
        if isinstance(value, (str, int, float, bool)) or value is None
    }


def execution_records(
    store,
    *,
    record_types: list[str] | tuple[str, ...] | None = None,
    limit: int = _DEFAULT_LIMIT,
    as_of_seq: int | None = None,
) -> dict[str, Any]:
    """List adoption-domain records at the requested watermark or the current heads."""
    wanted = tuple(record_types) if record_types is not None else EXECUTION_RECORD_TYPES
    if not isinstance(wanted, tuple) or any(not isinstance(t, str) for t in wanted) or not wanted:
        raise KernelError(invalid_input("record_types must be a nonempty array of record type names"))
    unknown = sorted(set(wanted) - set(EXECUTION_RECORD_TYPES))
    if unknown:
        raise KernelError(
            invalid_input(f"unknown execution record types: {', '.join(unknown)}")
        )
    limit = int(limit)
    if limit < 1 or limit > _MAX_LIMIT:
        raise KernelError(invalid_input(f"limit must be between 1 and {_MAX_LIMIT}"))

    items: list[dict[str, Any]] = []
    for object_type in wanted:
        for object_id in store.current_head_ids(object_type, as_of_seq=as_of_seq):
            head = store.get_head(object_type, object_id, "current", as_of_seq=as_of_seq)
            if head is None:
                continue
            revision_id = head["revision_id"]
            row = store.get_revision(
                ObjectRef(store.project_id, object_type, object_id, revision_id), as_of_seq=as_of_seq
            )
            if row is None:
                continue
            items.append(
                {
                    "object_type": object_type,
                    "object_id": object_id,
                    "revision_id": revision_id,
                    "head_version": str(head["head_version"]),
                    "payload_schema": row["payload_schema"],
                    "commit_seq": int(row["commit_seq"]),
                    "summary": _summary(row["payload"]),
                }
            )
    items.sort(key=lambda item: (item["commit_seq"], item["object_type"], item["object_id"]))
    total = len(items)
    truncated = total > limit
    return {
        "record_types": list(wanted),
        "total": total,
        "limit": limit,
        "truncated": truncated,
        "records": items[:limit],
        "note": "read-only listing; exact payload bodies stay behind records.get",
    }


__all__ = ["EXECUTION_RECORD_TYPES", "execution_records"]
