"""Read-only adapters for headless agent queries.

Transport handlers pass trusted scope and a resolved ledger watermark here.
This module projects existing kernel state and never owns a second state store.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Mapping

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, scope_mismatch
from ...data.store.privacy import (
    SEMANTIC_RECORD_TYPE,
    WORKBENCH_PRIVATE_TYPES,
    semantic_scope_visible,
)
from ...data.store.store import Store
from ...knowledge import ContextRequest, KnowledgeService, SourceMaterial


def resolve_context(
    store: Store, knowledge: KnowledgeService, payload: Mapping[str, Any], *,
    as_of_seq: int, session_id: str | None = None,
) -> dict[str, Any]:
    """Build a replayable context manifest from exact project revision refs."""
    task = ObjectRef.from_dict(payload["task_ref"]) if payload.get("task_ref") else None
    if task is not None and task.object_type != "task":
        raise KernelError(invalid_input("task_ref must reference a task"))
    attempt_raw = payload.get("attempt_ref")
    attempt = ObjectRef.from_dict(attempt_raw) if attempt_raw is not None else None
    if attempt is not None and attempt.object_type != "attempt":
        raise KernelError(invalid_input("attempt_ref must reference an attempt"))

    mandatory_refs = [ObjectRef.from_dict(ref) for ref in payload.get("mandatory_refs", ())]
    if task is None:
        task = next((ref for ref in mandatory_refs if ref.object_type == "task"), None)
    if attempt is None:
        attempt = next((ref for ref in mandatory_refs if ref.object_type == "attempt"), None)
    requested_refs = list(mandatory_refs)
    if task is not None:
        requested_refs.append(task)
    if attempt is not None:
        requested_refs.append(attempt)
    unique_refs = {(ref.object_type, ref.object_id, ref.revision_id): ref for ref in requested_refs}
    materials: list[SourceMaterial] = []
    mandatory_keys: list[str] = []
    mandatory_ref_dicts = [ref.to_dict() for ref in mandatory_refs]
    for ref in unique_refs.values():
        if ref.project_id != store.project_id:
            raise KernelError(scope_mismatch("context reference belongs to another project"))
        row = store.get_revision(ref, as_of_seq=as_of_seq)
        if row is None or ref.object_type in WORKBENCH_PRIVATE_TYPES or (
            ref.object_type == SEMANTIC_RECORD_TYPE
            and not semantic_scope_visible(row["payload"], session_id)
        ):
            raise KernelError(
                invalid_input(
                    "context reference is unavailable at as_of_seq: "
                    f"{ref.object_type}/{ref.object_id}@{ref.revision_id}"
                )
            )
        key_material = json.dumps(ref.to_dict(), sort_keys=True, separators=(",", ":"))
        key = "ref-" + hashlib.sha256(key_material.encode("utf-8")).hexdigest()[:32]
        source_kind = (
            ref.object_type
            if ref.object_type
            in {"requirement", "acceptance", "design", "environment", "error", "dependency"}
            else "project_material"
        )
        material_text = json.dumps(
            row["payload"], ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        token_count = knowledge.meter.estimate_tokens(material_text)
        current_revision = store.head_as_of(ref.object_type, ref.object_id, "current", as_of_seq)
        materials.append(
            SourceMaterial(
                key=key,
                project_id=ref.project_id,
                source_ref=ref,
                source_kind=source_kind,
                validity="current" if current_revision == ref.revision_id else "stale",
                freshness="fresh" if current_revision == ref.revision_id else "stale",
                token_count=token_count,
                token_mode="exact" if knowledge.meter.is_exact() else "estimated",
                priority=0 if ref == task else 10,
                content_digest=row["digest"],
            )
        )
        if ref.to_dict() in mandatory_ref_dicts or (not mandatory_refs and ref == task):
            mandatory_keys.append(key)

    request = ContextRequest(
        project_id=store.project_id,
        task_id=task.object_id if task is not None else "unassigned",
        attempt_id=attempt.object_id if attempt is not None else "none",
        purpose=payload["purpose"],
        model_context_limit=int(payload["model_context_limit"]),
        output_reserve=int(payload["output_reserve"]),
        token_budget=int(payload["token_budget"]),
        mandatory_refs=tuple(sorted(set(mandatory_keys))),
        query=payload.get("query", ""),
        allowed_shared_scopes=tuple(payload.get("allowed_shared_scopes", ())),
    )
    return knowledge.resolve_context(request, materials, as_of_seq=as_of_seq).to_dict()
