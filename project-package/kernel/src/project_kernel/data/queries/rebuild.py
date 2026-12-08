"""Read-model rebuild, head-consistency verification and typed revision reads.

``RebuildQueries`` is a mixin over the ledger reads, read transaction and
envelope helpers defined by the ``service.QueryService`` facade.
"""

from __future__ import annotations

import json
from typing import Any

from ...contracts import sha256_digest
from .watermarks import PROJECTION_VERSION


class RebuildQueries:
    """projection.rebuild / list_revisions / latest_revisions."""

    # projection rebuild (read-only safe) ----------------------------------
    def rebuild_read_model(
        self, projection: str = "all", *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        """Recompute the read models from the immutable ledger at one as_of.

        Read-only safety: nothing is written; the rebuild only reads revision /
        entity_head / head_history and lifecycle metadata. The ledger is
        append-only; diagnostics apply lifecycle visibility from the same read
        snapshot. A later deletion can suppress diagnostics even at an earlier
        as_of. Persisting a
        projection_checkpoint row needs a P01 DDL migration (ChangeRequest in
        docs/handoffs/P06.md); until then ``persisted`` stays false so a caller
        cannot mistake an in-memory rebuild for a durable projection.
        """
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            overview = self._recompute_projection("project.overview", as_of)
            coverage = self._recompute_projection("requirements.coverage", as_of)
            mismatches = self._verify_head_consistency(as_of)
            digest = sha256_digest(
                {"as_of_seq": str(as_of), "overview": overview, "coverage": coverage}
            )
            data = {
                "projection_name": projection,
                "as_of_seq": str(as_of),
                "projection_version": PROJECTION_VERSION,
                "consistent": not mismatches,
                "mismatches": mismatches,
                "rebuilt": {"project.overview": overview, "requirements.coverage": coverage},
                "digest": digest,
                "persisted": False,
                "requires_ddl": "projection_checkpoint(projection_name,as_of_seq,"
                "projection_version,status,error)",
                "consistency_basis": "append-only revision/head_history ledger;"
                " diagnostics apply lifecycle visibility at the read snapshot and as_of",
            }
            return env.finalize("projection.rebuild", data, as_of_seq=as_of)
        return {}  # pragma: no cover

    def _recompute_projection(self, name: str, as_of: int) -> dict[str, Any]:
        if name == "project.overview":
            counts = {
                r[0]: int(r[1])
                for r in self.store.conn.execute(
                    "SELECT type, COUNT(*) FROM entity WHERE created_seq<=? GROUP BY type", (as_of,)
                )
            }
            return {"object_counts": counts, "store_id": self.store.store_id}
        reqs = sorted(oid for oid, _, _ in self._current_heads("requirement", "current", as_of))
        return {"requirement_ids": reqs, "as_of_seq": str(as_of)}

    def _verify_head_consistency(self, as_of: int) -> list[dict[str, Any]]:
        from ..store.privacy import payload_visible

        mismatches: list[dict[str, Any]] = []
        for otype, oid, pointer, revision_id, _head_version, updated_seq in self.store.conn.execute(
            "SELECT type, object_id, pointer_name, revision_id, head_version,"
            " updated_seq FROM entity_head WHERE project_id=? AND updated_seq<=?",
            (self.store.project_id, as_of),
        ).fetchall():
            # A hidden head is not missing ledger history. Apply visibility at
            # the requested watermark before comparing or returning identifiers.
            if not payload_visible(
                self.store.conn, self.store.project_id, otype, oid, as_of_seq=as_of
            ):
                continue
            published = self.store.head_as_of(otype, oid, pointer, int(updated_seq))
            if published != revision_id:
                mismatches.append(
                    {
                        "type": otype,
                        "object_id": oid,
                        "pointer_name": pointer,
                        "reason": "head_history_mismatch",
                        "head_revision": revision_id,
                        "history_revision": published,
                    }
                )
            exists = self.store.conn.execute(
                "SELECT 1 FROM revision WHERE project_id=? AND type=? AND object_id=?"
                " AND revision_id=?",
                (self.store.project_id, otype, oid, revision_id),
            ).fetchone()
            if exists is None:
                mismatches.append(
                    {
                        "type": otype,
                        "object_id": oid,
                        "pointer_name": pointer,
                        "reason": "head_revision_missing",
                        "head_revision": revision_id,
                    }
                )
        return mismatches

    # list_revisions / latest_revisions (CR-3 typed read API) --------------
    def list_revisions(
        self, object_type: str, after_seq: int = 0, *, as_of_seq: str | int | None = None
    ) -> list[dict[str, Any]]:
        """All revisions of ``object_type`` in commit order, scoped to this project.

        ``commit_seq > after_seq`` and (optionally) ``commit_seq <= as_of_seq``.
        """
        bound = self._envelope().resolve_as_of(as_of_seq)
        from ..store.privacy import payload_visible

        rows = self.store.conn.execute(
            "SELECT object_id, revision_id, payload_json, digest, commit_seq FROM revision"
            " WHERE project_id=? AND type=? AND commit_seq > ? AND commit_seq <= ?"
            " ORDER BY commit_seq",
            (self.store.project_id, object_type, after_seq, bound),
        ).fetchall()
        return [
            {
                "object_id": r[0],
                "revision_id": r[1],
                "payload": json.loads(r[2]),
                "digest": r[3],
                "commit_seq": int(r[4]),
            }
            for r in rows
            if payload_visible(
                self.store.conn, self.store.project_id, object_type, str(r[0]), as_of_seq=bound
            )
        ]

    def latest_revisions(
        self, object_type: str, *, as_of_seq: str | int | None = None
    ) -> list[dict[str, Any]]:
        """Latest revision per object at ``as_of_seq`` (max ordinal), project-scoped.

        Truncates at the as_of watermark and returns exactly one row per object,
        ordered by ``object_id`` so callers get a stable typed read model.
        """
        env = self._envelope()
        from ..store.privacy import payload_visible

        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            rows = self.store.conn.execute(
                "SELECT r.object_id, r.revision_id, r.payload_json, r.digest, r.commit_seq,"
                " r.ordinal FROM revision r"
                " JOIN (SELECT object_id, MAX(ordinal) AS mo FROM revision"
                "        WHERE project_id=? AND type=? AND commit_seq<=?"
                "        GROUP BY object_id) m"
                "   ON m.object_id=r.object_id AND m.mo=r.ordinal"
                " WHERE r.project_id=? AND r.type=?"
                " ORDER BY r.object_id",
                (self.store.project_id, object_type, as_of, self.store.project_id, object_type),
            ).fetchall()
            return [
                {
                    "object_id": r[0],
                    "revision_id": r[1],
                    "payload": json.loads(r[2]),
                    "digest": r[3],
                    "commit_seq": int(r[4]),
                    "ordinal": int(r[5]),
                    "as_of_seq": str(as_of),
                }
                for r in rows
                if payload_visible(
                    self.store.conn, self.store.project_id, object_type, str(r[0]), as_of_seq=as_of
                )
            ]
        return []  # pragma: no cover
