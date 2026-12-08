"""Shared visibility rules for semantic-record lifecycle suppression."""

from __future__ import annotations

import json
from typing import Any

from ...contracts.dto import ObjectRef

SEMANTIC_RECORD_TYPE = "semantic_record"
WORKBENCH_PRIVATE_TYPES = frozenset({
    "module_member_term", "module_conversation", "module_conversation_intent",
    "conversation_context_packet", "conversation_question", "conversation_dispatch_intent",
    "project_workbench_operation",
})


def is_personal_description(payload: Any) -> bool:
    """Use the same conservative classifier at candidate and export boundaries."""
    if not isinstance(payload, dict):
        return False
    return (
        payload.get("record_type") == "user_knowledge"
        or payload.get("data_class") in {"personal_description", "personal_derived"}
        or payload.get("scope") == "user"
        or payload.get("kind") in {"user_profile", "personal_description"}
    )


def lifecycle_state(conn, project_id: str, object_id: str) -> dict[str, Any] | None:
    rows = conn.execute(
        "SELECT effective_seq, action, principal_id, reason_code"
        " FROM semantic_record_lifecycle WHERE project_id=? AND object_id=?"
        " ORDER BY effective_seq",
        (project_id, object_id),
    ).fetchall()
    if not rows:
        return None
    if any(row[1] == "deleted" for row in rows):
        row = next(row for row in reversed(rows) if row[1] == "deleted")
        return {
            "effective_seq": int(row[0]), "action": "deleted",
            "principal_id": str(row[2]), "reason_code": str(row[3]),
        }
    row = rows[0]
    return {
        "effective_seq": int(row[0]), "action": "withdrawn",
        "principal_id": str(row[2]), "reason_code": str(row[3]),
    }


def revision_visible(conn, ref: ObjectRef, *, as_of_seq: int | None = None) -> bool:
    if ref.object_type != SEMANTIC_RECORD_TYPE:
        return True
    state = lifecycle_state(conn, ref.project_id, ref.object_id)
    if state is None:
        return True
    if state["action"] == "deleted":
        return False
    if as_of_seq is None:
        return False
    return int(as_of_seq) < int(state["effective_seq"])


def payload_visible(conn, project_id: str, object_type: str, object_id: str, *, as_of_seq=None) -> bool:
    if object_type != SEMANTIC_RECORD_TYPE:
        return True
    # A lightweight synthetic ref avoids duplicating lifecycle policy. The
    # revision id is irrelevant to a stable-object lifecycle decision.
    ref = ObjectRef(project_id, object_type, object_id, "lifecycle-check")
    return revision_visible(conn, ref, as_of_seq=as_of_seq)


def semantic_scope_visible(payload: Any, session_id: str | None) -> bool:
    """A conversation record requires the matching host-authenticated session."""
    if not isinstance(payload, dict):
        return False
    scope = payload.get("scope")
    return scope == "project" or (
        scope == "conversation" and session_id is not None
        and payload.get("conversation_id") == session_id
    )


class SemanticReadScope:
    """Resolve exact semantic pins within one project's fixed read snapshot."""

    def __init__(self, conn, project_id: str, as_of_seq: int, session_id: str | None):
        self.conn = conn
        self.project_id = project_id
        self.as_of_seq = as_of_seq
        self.session_id = session_id
        self._scope_cache: dict[ObjectRef, bool] = {}
        self._lifecycle_cache: dict[str, bool] = {}

    def _allows_scope(self, ref: ObjectRef) -> bool:
        if ref.project_id != self.project_id:
            return False
        if ref not in self._scope_cache:
            row = self.conn.execute(
                "SELECT payload_json FROM revision"
                " WHERE project_id=? AND type=? AND object_id=? AND revision_id=? AND commit_seq<=?",
                (ref.project_id, ref.object_type, ref.object_id, ref.revision_id, self.as_of_seq),
            ).fetchone()
            self._scope_cache[ref] = bool(row) and semantic_scope_visible(json.loads(row[0]), self.session_id)
        return self._scope_cache[ref]

    def _allows_lifecycle(self, ref: ObjectRef) -> bool:
        if ref.object_id not in self._lifecycle_cache:
            self._lifecycle_cache[ref.object_id] = revision_visible(
                self.conn, ref, as_of_seq=self.as_of_seq
            )
        return self._lifecycle_cache[ref.object_id]

    def allows(self, ref: ObjectRef) -> bool:
        if ref.object_type in WORKBENCH_PRIVATE_TYPES:
            # Address and current-term authorization belongs to the Workbench reader.
            return False
        return ref.object_type != SEMANTIC_RECORD_TYPE or (
            self._allows_scope(ref) and self._allows_lifecycle(ref)
        )

    def event_refs(self, refs: list[Any]) -> list[Any] | None:
        """Keep public event metadata when only its lifecycle-suppressed refs are hidden."""
        permitted = []
        private = False
        for raw in refs:
            if isinstance(raw, dict) and raw.get("object_type") in WORKBENCH_PRIVATE_TYPES:
                private = True
                continue
            if not isinstance(raw, dict) or raw.get("object_type") != SEMANTIC_RECORD_TYPE:
                permitted.append(raw)
                continue
            try:
                ref = ObjectRef.from_dict(raw)
            except (KeyError, TypeError, ValueError):
                private = True
                continue
            if not self._allows_scope(ref):
                private = True
            elif self._allows_lifecycle(ref):
                permitted.append(raw)
        return None if private and not permitted else permitted
