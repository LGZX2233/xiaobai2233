"""Record an authenticated DSH turn as provenance of a managed task."""

from __future__ import annotations

import hashlib
from pathlib import Path

from ...application.execution_flow.root_snapshot import canonical_path
from ...application.security import require_scope
from ...contracts import sha256_digest
from ...contracts.dto import CommandContext, ObjectRef, ResolvedScope
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.store.uow import UnitOfWork
from .artifact_capture import _read_file

LINK_CAPABILITY = "host.project-lineage.link"
LINK_TYPE = "project_result_lineage"
_MAX_FILE_BYTES = 2 * 1024 * 1024


def _observe_file(root: Path, artifact: dict) -> dict:
    relative = canonical_path(artifact["path"])
    result = {"path": relative, "event_seq": artifact["seq"], "kind": artifact["kind"]}
    file = root / relative
    try:
        if file.lstat().st_size > _MAX_FILE_BYTES:
            return {**result, "state": "size_limit"}
        content = _read_file(root, relative, max_bytes=_MAX_FILE_BYTES)
    except FileNotFoundError:
        return {**result, "state": "missing"}
    except (OSError, KernelError):
        return {**result, "state": "unavailable"}
    return {**result, "state": "observed", "sha256": hashlib.sha256(content).hexdigest(),
            "size_bytes": len(content)}


def link_project_result(store, scope: ResolvedScope, *, task, result, root: Path) -> dict:
    """Link a host-verified source turn without changing its task or file bytes."""
    require_scope(store, scope, LINK_CAPABILITY)
    task_ref = ObjectRef.from_dict(task)
    if task_ref.project_id != scope.project_id or task_ref.object_type != "task" or set(task) != {
        *task_ref.to_dict(), "digest"
    }:
        raise KernelError(invalid_input("task lineage requires the exact local task reference"))
    host_source = {
        "session_id": result["sessionId"], "turn": result["turn"], "end_seq": result["endSeq"],
        "ended_at": result["endedAt"], "host_state": result["hostState"],
        "request": result["request"], "reported_artifacts": result["artifacts"],
        "files_truncated": result["filesTruncated"],
    }
    if not isinstance(host_source["reported_artifacts"], list) or len(host_source["reported_artifacts"]) > 8:
        raise KernelError(invalid_input("host result exceeds the lineage bounds"))
    source_digest = sha256_digest(host_source)
    link_id = "result-" + sha256_digest([task_ref.object_id, host_source["session_id"], host_source["end_seq"]])
    key = "link-" + sha256_digest([task, source_digest])
    ctx = CommandContext(scope, key, key, sha256_digest({"task": task, "source": host_source}))

    def publish(handles):
        head = store.get_head("task", task_ref.object_id, "current")
        row = store.get_revision(task_ref)
        if head is None or head["revision_id"] != task_ref.revision_id or row is None or row["digest"] != task["digest"]:
            raise KernelError(stale_revision("task revision changed before the source was linked"))
        if row["payload"].get("phase") == "closed":
            raise KernelError(invalid_input("a closed task cannot acquire new sources"))
        preceding = store.get_head(LINK_TYPE, link_id, "current")
        if preceding is not None:
            ref = ObjectRef(store.project_id, LINK_TYPE, link_id, preceding["revision_id"])
            existing = store.get_revision(ref)["payload"]
            if existing["source_digest"] != source_digest:
                raise KernelError(stale_revision("the original host result differs from the saved source"))
            handles.outcome.object_refs = (ref,)
            return
        body = {"task_ref": task, "source": host_source, "source_digest": source_digest,
                "artifact_observations": [_observe_file(root, value) for value in host_source["reported_artifacts"]]}
        link = handles.records.append_revision(LINK_TYPE, link_id, body, "project_result_lineage.v1")
        handles.records.publish_head(link, "current", "0")
        handles.audit("host.project_result.linked", body, object_refs=[task_ref.to_dict(), link.to_dict()])
        handles.outcome.object_refs = (link,)

    return UnitOfWork(store, ctx, "host.project_result.link").execute(publish).to_dict()
