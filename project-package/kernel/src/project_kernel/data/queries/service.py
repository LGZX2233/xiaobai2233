"""Read-only QueryService over the P01 store.

Queries run SELECT-only against the same read connection; they never run DDL,
never call migrations, never launch shell probes, and never advance writes.
Every read model is scoped by an as_of watermark and returns the QueryEnvelope
fields (source_watermarks/freshness/completeness/gaps/next_page_token) plus the
query payload under ``data`` (legacy top-level aliases kept for P10 callers).

The read models themselves live in cohesive mixins: ``timeline`` (overview,
timeline, trace, coverage), ``attempts`` (attempt comparison), ``reports``
(approvals, environment, archive) and ``rebuild`` (projection rebuild plus the
typed revision reads). This module keeps the public ``QueryService`` facade, the
short read transaction, the envelope/pagination plumbing and the shared ledger
reads. ``_category`` and ``_normalize_fact`` remain importable from here.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from typing import Any, Iterator

from ...contracts import sha256_digest
from ...contracts.dto import Cursor, ObjectRef
from ...contracts.errors import KernelError, invalid_input, reference_not_found
from ...data.store.store import Store
from ..store.privacy import SEMANTIC_RECORD_TYPE, WORKBENCH_PRIVATE_TYPES, SemanticReadScope
from .attempts import AttemptQueries
from .common import _category as _category
from .common import _normalize_fact as _normalize_fact
from .rebuild import RebuildQueries
from .reports import ReportQueries
from .timeline import TimelineQueries
from .watermarks import (
    ReadEnvelope,
    decode_page_token,
    encode_page_token,
)


class QueryService(TimelineQueries, AttemptQueries, ReportQueries, RebuildQueries):
    """Public read-model facade: one short read transaction per query."""

    def __init__(self, store: Store):
        self.store = store

    # -- read-transaction / envelope helpers --------------------------------
    @contextmanager
    def _read_tx(self) -> Iterator[None]:
        """Fix the first page inside one short SQLite read transaction."""
        conn = self.store.conn
        started = False
        if not conn.in_transaction:
            conn.execute("BEGIN DEFERRED")
            started = True
        try:
            yield
        finally:
            if started:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass

    def _envelope(self, *, snapshot_only: bool = False) -> ReadEnvelope:
        return ReadEnvelope(
            self.store.conn, self.store.project_id, self.store.store_id, snapshot_only=snapshot_only,
        )

    def _filter_hash(self, query: str, filters: Any) -> str:
        return sha256_digest({"query": query, "filters": filters})

    # command.receipt ------------------------------------------------------
    def command_receipt(
        self,
        principal_id: str,
        idempotency_key: str,
        *,
        as_of_seq: str | int | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any] | None:
        with self._read_tx():
            found = self.store.get_receipt(principal_id, idempotency_key)
            if found is None:
                return None
            as_of = self._envelope().resolve_as_of(as_of_seq)
            receipt = found["receipt"]
            if int(receipt["commit_seq"]) > as_of:
                return None
            visibility = SemanticReadScope(self.store.conn, self.store.project_id, as_of, session_id)
            for raw in receipt.get("object_refs", ()):
                if isinstance(raw, dict) and raw.get("object_type") in WORKBENCH_PRIVATE_TYPES:
                    return None
                if not isinstance(raw, dict) or raw.get("object_type") != SEMANTIC_RECORD_TYPE:
                    continue
                try:
                    ref = ObjectRef.from_dict(raw)
                except (KeyError, TypeError, ValueError):
                    return None
                if not visibility.allows(ref):
                    # The exact receipt can encode the same identity elsewhere,
                    # including operation_id. Suppress the entire read response.
                    return None
            return found

    # events.read ----------------------------------------------------------
    def events_read(
        self, after: Cursor, *, as_of_seq: str | int | None = None, limit: int | None = None,
        session_id: str | None = None,
    ) -> list[dict[str, Any]]:
        with self._read_tx():
            as_of = self._envelope().resolve_as_of(as_of_seq)
            sql = (
                "SELECT commit_seq, event_index, event_type, event_schema, object_refs, command_id"
                " FROM audit_event WHERE (commit_seq > ? OR (commit_seq = ? AND event_index > ?))"
                " AND commit_seq <= ? ORDER BY commit_seq, event_index"
            )
            params = [int(after.commit_seq), int(after.commit_seq), after.event_index, as_of]
            if limit is not None and (not isinstance(limit, int) or not 1 <= limit <= 1000):
                raise KernelError(invalid_input("event limit must be between 1 and 1000"))
            visibility = SemanticReadScope(self.store.conn, self.store.project_id, as_of, session_id)
            events = []
            for r in self.store.conn.execute(sql, params):
                visible_refs = visibility.event_refs(json.loads(r[4]) if r[4] else [])
                if visible_refs is None:
                    continue
                events.append({
                    "commit_seq": str(r[0]),
                    "event_index": r[1],
                    "event_type": r[2],
                    "event_schema": r[3],
                    "object_refs": visible_refs,
                    "command_id": r[5],
                })
                if limit is not None and len(events) >= limit:
                    break
            return events

    # operation.status -----------------------------------------------------
    def operation_status(
        self, operation_id: str, *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        with self._read_tx():
            as_of = self._envelope().resolve_as_of(as_of_seq)
            for kind in (
                "delivery",
                "evidence_operation",
                "dataset_export_operation",
                "environment_probe",
                "verification_operation",
                "attempt",
                "project_binding_operation",
                "output_cleanup_operation",
            ):
                revision = self.store.head_as_of(kind, operation_id, "current", as_of)
                if revision is not None:
                    rev = self.store.get_revision(
                        ObjectRef(self.store.project_id, kind, operation_id, revision)
                    )
                    return {"operation_id": operation_id, "operation_kind": kind, **rev["payload"]}
            raise KernelError(reference_not_found(f"operation {operation_id} not found"))

    # -- ledger read helpers ------------------------------------------------
    def _current_heads(
        self, object_type: str, pointer: str, as_of: int
    ) -> list[tuple[str, str, int]]:
        rows = self.store.conn.execute(
            "SELECT h.object_id, h.revision_id, h.commit_seq FROM head_history h"
            " JOIN (SELECT object_id, MAX(commit_seq) AS mc FROM head_history"
            "        WHERE type=? AND pointer_name=? AND commit_seq<=? GROUP BY object_id) m"
            "   ON m.object_id=h.object_id AND m.mc=h.commit_seq"
            " WHERE h.type=? AND h.pointer_name=?",
            (object_type, pointer, as_of, object_type, pointer),
        ).fetchall()
        return [(r[0], r[1], int(r[2])) for r in rows]

    def _payload(self, object_type: str, object_id: str, revision_id: str) -> dict[str, Any] | None:
        row = self.store.conn.execute(
            "SELECT payload_json FROM revision WHERE project_id=? AND type=? AND object_id=?"
            " AND revision_id=?",
            (self.store.project_id, object_type, object_id, revision_id),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def _all_objects_at(self, object_type: str, as_of: int) -> list[tuple[str, int]]:
        rows = self.store.conn.execute(
            "SELECT object_id, MIN(created_seq) FROM entity WHERE type=? AND created_seq<=?"
            " GROUP BY object_id",
            (object_type, as_of),
        ).fetchall()
        return [(r[0], int(r[1])) for r in rows]

    def _latest_revision_at(
        self, object_type: str, object_id: str, as_of: int
    ) -> tuple[str, dict[str, Any], int] | None:
        row = self.store.conn.execute(
            "SELECT revision_id, payload_json, commit_seq FROM revision"
            " WHERE project_id=? AND type=? AND object_id=? AND commit_seq<=?"
            " ORDER BY commit_seq DESC, ordinal DESC LIMIT 1",
            (self.store.project_id, object_type, object_id, as_of),
        ).fetchone()
        if row is None:
            return None
        return row[0], json.loads(row[1]), int(row[2])

    def _revisions_at(
        self, object_type: str, as_of: int
    ) -> list[tuple[str, str, dict[str, Any], int, int]]:
        rows = self.store.conn.execute(
            "SELECT object_id, revision_id, payload_json, commit_seq, ordinal FROM revision"
            " WHERE project_id=? AND type=? AND commit_seq<=? ORDER BY commit_seq, ordinal",
            (self.store.project_id, object_type, as_of),
        ).fetchall()
        return [(r[0], r[1], json.loads(r[2]), int(r[3]), int(r[4])) for r in rows]

    def _page(
        self,
        items: list[dict[str, Any]],
        *,
        query: str,
        filters: dict[str, Any],
        as_of: int,
        limit: int,
        page_token: str | None,
        last_key_field: str = "_sort",
        ascending: bool = False,
    ) -> tuple[list[dict[str, Any]], str | None, int]:
        filter_hash = self._filter_hash(query, filters)
        cursor_key: str | None = None
        if page_token:
            token_as_of, cursor_key = decode_page_token(
                page_token,
                query=query,
                project_id=self.store.project_id,
                store_id=self.store.store_id,
                filter_hash=filter_hash,
                requested_as_of=as_of,
            )
            # A token always continues at its own watermark; never jump ahead of it.
            as_of = min(as_of, token_as_of)
        # Re-apply the effective watermark so a continuation page cannot include
        # rows committed after the first page fixed its as_of.
        items = [i for i in items if int(i.get("commit_seq", 0)) <= as_of]
        if cursor_key is not None:
            # The cursor is the last key already returned, so continuation walks
            # in the direction the caller sorted. Comparing with "<" in both
            # directions made an ascending second page re-read the first one.
            if ascending:
                items = [i for i in items if str(i.get(last_key_field, "")) > cursor_key]
            else:
                items = [i for i in items if str(i.get(last_key_field, "")) < cursor_key]
        if len(items) > limit:
            page = items[:limit]
            next_token = encode_page_token(
                query=query,
                project_id=self.store.project_id,
                store_id=self.store.store_id,
                filter_hash=filter_hash,
                as_of_seq=as_of,
                last_key=str(page[-1].get(last_key_field, "")),
            )
        else:
            page = items
            next_token = None
        return page, next_token, as_of
