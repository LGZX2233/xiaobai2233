"""Store: the only SQLite writer for project data (P01 owner).

Opens one connection per project DB. Read/write access goes through the typed
repository methods and the UnitOfWork; no generic UPDATE interface is exposed.
Read-only connections refuse all writes and never run DDL.
"""

from __future__ import annotations

import json
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, permission_denied, schema_incompatible, scope_mismatch
from . import migrations
from .connection import open_read_only
from .schema import FLOW_DOMAIN_DDL, LEGACY_KNOWLEDGE_DDL, PROJECT_DDL, SEMANTIC_PRIVACY_DDL

PROJECT_MIGRATIONS: list[tuple[str, str]] = [
    ("0001_initial_project_schema", PROJECT_DDL),
    ("0002_flow_domain_tables", FLOW_DOMAIN_DDL),
    ("0003_legacy_knowledge_tables", LEGACY_KNOWLEDGE_DDL),
    ("0004_semantic_record_lifecycle", SEMANTIC_PRIVACY_DDL),
]


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)
    ).fetchone() is not None


def _has_project_identity(conn: sqlite3.Connection, project_id: str, store_id: str) -> bool:
    if not _table_exists(conn, "project_meta"):
        return False
    rows = conn.execute("SELECT project_id,store_id,schema_version FROM project_meta").fetchall()
    if not rows:
        return False
    if len(rows) != 1 or rows[0][:2] != (project_id, store_id):
        raise KernelError(
            scope_mismatch("persisted project/store identity differs from requested identity")
        )
    if rows[0][2] != migrations.SCHEMA_VERSION:
        raise KernelError(
            schema_incompatible("project schema stamp differs from supported schema version")
        )
    return True


class Store:
    def __init__(
        self, conn: sqlite3.Connection, project_id: str, store_id: str, read_only: bool = False
    ):
        self.conn = conn
        self.project_id = project_id
        self.store_id = store_id
        self.read_only = read_only
        self._access_fence = None

    # -- lifecycle ---------------------------------------------------------
    @classmethod
    def open_project(
        cls, path: Path, project_id: str, store_id: str, read_only: bool = False,
        *, require_identity: bool = False,
    ) -> "Store":
        if str(path) == ":memory:":
            if read_only:
                raise KernelError(
                    permission_denied("an in-memory project cannot be reopened read-only")
                )
            if require_identity:
                raise KernelError(permission_denied("an in-memory project has no persisted identity to reopen"))
            return cls._open_project_connection(path, project_id, store_id, read_only=False)
        path = Path(path).resolve()
        if not read_only:
            from .access_fence import ProjectAccessFence

            fence = ProjectAccessFence(path)
            try:
                store = cls._open_with_open_race_retry(path, project_id, store_id, require_identity)
            except BaseException:
                fence.close()
                raise
            store._access_fence = fence
            return store
        return cls._open_project_connection(path, project_id, store_id, read_only=True)

    # WAL open handshakes race on Windows when a closing connection deletes the
    # -shm/-wal pair while another connection is mid-open: BEGIN IMMEDIATE then
    # fails transiently with "attempt to write a readonly database". The error
    # is indistinguishable from a genuinely read-only file, so retries are
    # bounded and the original error propagates once the deadline passes.
    _OPEN_RACE_RETRY_SECONDS = 2.5
    _OPEN_RACE_RETRY_INTERVAL = 0.05

    @classmethod
    def _open_with_open_race_retry(
        cls, path: Path, project_id: str, store_id: str, require_identity: bool,
    ) -> "Store":
        deadline = time.monotonic() + cls._OPEN_RACE_RETRY_SECONDS
        while True:
            try:
                return cls._open_project_connection(
                    path, project_id, store_id, read_only=False, require_identity=require_identity,
                )
            except sqlite3.OperationalError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(cls._OPEN_RACE_RETRY_INTERVAL)

    @classmethod
    def _open_project_connection(cls, path, project_id, store_id, read_only, require_identity=False):
        # During initialization, use explicit SQL transaction control so that
        # executescript does not implicitly commit before a migration.
        target = path.as_uri() + "?mode=rw" if require_identity else str(path)
        conn = (
            open_read_only(path)
            if read_only
            else sqlite3.connect(target, uri=require_identity, isolation_level=None, autocommit=True)
        )
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            if read_only:
                conn.execute("PRAGMA query_only = ON")
                migrations.verify_migrations(conn, PROJECT_MIGRATIONS)
                if not _has_project_identity(conn, project_id, store_id):
                    raise KernelError(
                        scope_mismatch("read-only project store has no persisted identity")
                    )
            else:
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("BEGIN IMMEDIATE")
                stamped = _has_project_identity(conn, project_id, store_id)
                if require_identity and not stamped:
                    raise KernelError(scope_mismatch("project store has no persisted identity to reopen"))
                if not stamped and _table_exists(conn, "entity"):
                    foreign = conn.execute(
                        "SELECT 1 FROM entity WHERE project_id <> ? LIMIT 1", (project_id,)
                    ).fetchone()
                    if foreign is not None:
                        raise KernelError(
                            scope_mismatch("project ledger contains another project's records")
                        )
                if require_identity:
                    migrations.verify_migrations(conn, PROJECT_MIGRATIONS)
                else:
                    migrations.apply_migrations(conn, PROJECT_MIGRATIONS)
                if not stamped:
                    conn.execute(
                        "INSERT INTO project_meta(project_id,store_id,schema_version,created_at)"
                        " VALUES(?,?,?,?)",
                        (
                            project_id,
                            store_id,
                            migrations.SCHEMA_VERSION,
                            datetime.now(timezone.utc).isoformat(),
                        ),
                    )
                conn.execute("COMMIT")
                conn.execute("PRAGMA journal_mode = WAL")
                conn.autocommit = sqlite3.LEGACY_TRANSACTION_CONTROL
        except BaseException:
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
            finally:
                conn.close()
            raise
        return cls(conn, project_id, store_id, read_only=read_only)

    def close(self) -> None:
        try:
            self.conn.close()
        finally:
            if self._access_fence is not None:
                self._access_fence.close()
                self._access_fence = None

    def _guard_write(self) -> None:
        if self.read_only:
            raise KernelError(permission_denied("read-only store; writes rejected"))

    # -- sequences ---------------------------------------------------------
    def next_commit_seq(self) -> int:
        row = self.conn.execute(
            "SELECT COALESCE(MAX(commit_seq), 0) + 1 FROM commit_log"
        ).fetchone()
        return int(row[0])

    # -- reads -------------------------------------------------------------
    def get_revision(self, ref: ObjectRef, *, as_of_seq: int | None = None) -> dict[str, Any] | None:
        from .privacy import revision_visible

        if not revision_visible(self.conn, ref, as_of_seq=as_of_seq):
            return None
        row = self.conn.execute(
            "SELECT payload_json, digest, commit_seq, ordinal, payload_schema, principal_id"
            " FROM revision WHERE project_id=? AND type=? AND object_id=? AND revision_id=?",
            (ref.project_id, ref.object_type, ref.object_id, ref.revision_id),
        ).fetchone()
        if row is None:
            return None
        if as_of_seq is not None and int(row[2]) > int(as_of_seq):
            return None
        return {
            "payload": json.loads(row[0]),
            "digest": row[1],
            "commit_seq": int(row[2]),
            "ordinal": int(row[3]),
            "payload_schema": row[4],
            "principal_id": row[5],
        }

    def semantic_record_lifecycle(self, object_id: str) -> dict[str, Any] | None:
        from .privacy import lifecycle_state

        return lifecycle_state(self.conn, self.project_id, object_id)

    def semantic_record_visible(self, ref: ObjectRef, *, as_of_seq: int | None = None) -> bool:
        from .privacy import revision_visible

        return revision_visible(self.conn, ref, as_of_seq=as_of_seq)

    def get_head(
        self, object_type: str, object_id: str, pointer_name: str, *, as_of_seq: int | None = None
    ) -> dict[str, Any] | None:
        from .privacy import payload_visible

        if not payload_visible(self.conn, self.project_id, object_type, object_id, as_of_seq=as_of_seq):
            return None
        identity = (self.project_id, object_type, object_id, pointer_name)
        if as_of_seq is None:
            row = self.conn.execute(
                "SELECT revision_id, head_version, updated_seq FROM entity_head"
                " WHERE project_id=? AND type=? AND object_id=? AND pointer_name=?", identity,
            ).fetchone()
        else:
            row = self.conn.execute(
                "SELECT revision_id, head_version, commit_seq FROM head_history"
                " WHERE project_id=? AND type=? AND object_id=? AND pointer_name=? AND commit_seq<=?"
                " ORDER BY commit_seq DESC LIMIT 1", (*identity, as_of_seq),
            ).fetchone()
        if row is None:
            return None
        return {"revision_id": row[0], "head_version": int(row[1]), "updated_seq": int(row[2])}

    def current_revisions(self) -> list[dict[str, Any]]:
        """Project-scoped current records for conservative reference scanning."""
        from .privacy import payload_visible

        rows = self.conn.execute(
            "SELECT r.type, r.object_id, r.revision_id, r.payload_json, r.digest "
            "FROM entity_head h JOIN revision r ON r.project_id=h.project_id "
            "AND r.type=h.type AND r.object_id=h.object_id AND r.revision_id=h.revision_id "
            "WHERE h.project_id=? AND h.pointer_name='current' ORDER BY r.type, r.object_id",
            (self.project_id,),
        ).fetchall()
        return [
            {
                "object_type": row[0],
                "object_id": row[1],
                "revision_id": row[2],
                "payload": json.loads(row[3]),
                "digest": row[4],
            }
            for row in rows
            if payload_visible(self.conn, self.project_id, str(row[0]), str(row[1]))
        ]

    def current_head_ids(
        self, object_type: str, pointer_name: str = "current", *, as_of_seq: int | None = None
    ) -> list[str]:
        """Return visible object ids with the specified head, optionally at a fixed watermark."""
        from .privacy import payload_visible

        identity = (self.project_id, object_type, pointer_name)
        if as_of_seq is None:
            rows = self.conn.execute(
                "SELECT object_id FROM entity_head WHERE project_id=? AND type=? AND pointer_name=?"
                " ORDER BY object_id",
                identity,
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT DISTINCT object_id FROM head_history"
                " WHERE project_id=? AND type=? AND pointer_name=? AND commit_seq<=?"
                " ORDER BY object_id",
                (*identity, as_of_seq),
            ).fetchall()
        return [
            str(row[0]) for row in rows
            if payload_visible(self.conn, self.project_id, object_type, str(row[0]), as_of_seq=as_of_seq)
        ]

    def revision_payloads(
        self, object_type: str, object_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Read immutable revision payloads without exposing SQL to application services."""
        sql = (
            "SELECT object_id, revision_id, payload_json, digest, commit_seq, ordinal "
            "FROM revision WHERE project_id=? AND type=?"
        )
        params: list[Any] = [self.project_id, object_type]
        if object_id is not None:
            sql += " AND object_id=?"
            params.append(object_id)
        # Preserve ledger insertion order across object ids. Consumers such as
        # knowledge scoring use commit order as the causal sequence; ordering
        # by object id would make a restart produce a different score trace.
        sql += " ORDER BY commit_seq, ordinal, object_id"
        rows = self.conn.execute(sql, params).fetchall()
        from .privacy import payload_visible

        return [
            {
                "object_id": row[0],
                "revision_id": row[1],
                "payload": json.loads(row[2]),
                "digest": row[3],
                "commit_seq": int(row[4]),
                "ordinal": int(row[5]),
            }
            for row in rows
            if payload_visible(self.conn, self.project_id, object_type, str(row[0]))
        ]

    def head_as_of(
        self, object_type: str, object_id: str, pointer_name: str, as_of_seq: int
    ) -> str | None:
        """Last revision published to *pointer_name* at or before as_of_seq."""
        head = self.get_head(object_type, object_id, pointer_name, as_of_seq=as_of_seq)
        return head["revision_id"] if head else None

    def get_receipt(self, principal_id: str, idempotency_key: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT input_hash, receipt_json FROM command_receipt"
            " WHERE principal_id=? AND idempotency_key=?",
            (principal_id, idempotency_key),
        ).fetchone()
        if row is None:
            return None
        return {"input_hash": row[0], "receipt": json.loads(row[1])}

    # -- writes (typed, used by UnitOfWork) --------------------------------
    def set_project_meta(
        self, project_id: str, store_id: str, schema_version: str, created_at: str
    ) -> None:
        self._guard_write()
        self.conn.execute(
            "INSERT OR IGNORE INTO project_meta (project_id, store_id, schema_version, created_at)"
            " VALUES (?,?,?,?)",
            (project_id, store_id, schema_version, created_at),
        )

    def get_project_meta(self) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT store_id, schema_version, created_at FROM project_meta WHERE project_id=?",
            (self.project_id,),
        ).fetchone()
        return (
            None
            if row is None
            else {"store_id": row[0], "schema_version": row[1], "created_at": row[2]}
        )
