"""Bounded ledger reads used by the v2 context renderer."""

from __future__ import annotations

import json
from typing import Any, Iterable

from ..store.store import Store


class ContextRenderQueries:
    def __init__(self, store: Store):
        self.store = store

    def current_records_at(
        self,
        object_types: Iterable[str],
        as_of_seq: int,
        *,
        object_ids: Iterable[str] | None = None,
        object_refs: Iterable[tuple[str, str]] | None = None,
        payload_ref_field: str | None = None,
        payload_ref_ids: Iterable[str] = (),
        any_payload_ref_ids: Iterable[str] = (),
        payload_status: str | None = None,
        limit: int | None = None,
        newest_first: bool = False,
    ) -> tuple[list[dict[str, Any]], bool]:
        kinds = tuple(sorted(set(object_types)))
        if not kinds:
            return [], False
        ids = tuple(sorted(set(object_ids or ())))
        refs = tuple(sorted(set(object_refs or ())))
        ref_ids = tuple(sorted(set(payload_ref_ids)))
        any_ref_ids = tuple(sorted(set(any_payload_ref_ids)))
        if sum(bool(value) for value in (ids, refs, ref_ids, any_ref_ids)) > 1:
            raise ValueError("context render query accepts one reference filter")
        if payload_ref_field is not None and not ref_ids:
            return [], False
        if limit is not None and limit < 1:
            raise ValueError("context render query limit must be positive")
        marks = ",".join("?" for _ in kinds)
        id_filter = ""
        if ids:
            id_filter = " AND object_id IN (" + ",".join("?" for _ in ids) + ")"
        ref_filter = ""
        if refs:
            ref_filter = " AND (" + " OR ".join("(type=? AND object_id=?)" for _ in refs) + ")"
        visibility_filter = ""
        if "semantic_record" in kinds:
            visibility_filter = (
                " AND (h.type <> 'semantic_record' OR NOT EXISTS ("
                "SELECT 1 FROM semantic_record_lifecycle lifecycle"
                " WHERE lifecycle.project_id=h.project_id"
                " AND lifecycle.object_id=h.object_id"
                " AND (lifecycle.action='deleted' OR lifecycle.effective_seq<=?)))"
            )
        sql = (
            "WITH ranked AS ("
            " SELECT type, object_id, revision_id, commit_seq,"
            " ROW_NUMBER() OVER (PARTITION BY type, object_id ORDER BY commit_seq DESC) AS row_num"
            " FROM head_history h WHERE h.project_id=? AND h.pointer_name='current'"
            " AND commit_seq<=?"
            f" AND type IN ({marks}){id_filter}{ref_filter}{visibility_filter}"
            ") SELECT h.type, h.object_id, h.revision_id, h.commit_seq,"
            " r.payload_json, r.digest FROM ranked h JOIN revision r"
            " ON r.project_id=? AND r.type=h.type AND r.object_id=h.object_id"
            " AND r.revision_id=h.revision_id WHERE h.row_num=1"
        )
        params: list[Any] = [
            self.store.project_id,
            as_of_seq,
            *kinds,
            *ids,
            *(part for ref in refs for part in ref),
            *((as_of_seq,) if visibility_filter else ()),
            self.store.project_id,
        ]
        if ref_ids:
            sql += " AND json_extract(r.payload_json, ?) IN (" + ",".join("?" for _ in ref_ids) + ")"
            params.extend((f"$.{payload_ref_field}.object_id", *ref_ids))
        elif any_ref_ids:
            sql += (
                " AND EXISTS (SELECT 1 FROM json_tree(r.payload_json) AS refs"
                " WHERE refs.key='object_id' AND refs.value IN ("
                + ",".join("?" for _ in any_ref_ids)
                + "))"
            )
            params.extend(any_ref_ids)
        if payload_status is not None:
            sql += " AND json_extract(r.payload_json, '$.status')=?"
            params.append(payload_status)
        sql += " ORDER BY h.commit_seq " + ("DESC" if newest_first else "ASC") + ", h.type, h.object_id"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit + 1)
        rows = self.store.conn.execute(
            sql,
            params,
        ).fetchall()
        more = limit is not None and len(rows) > limit
        if more:
            rows = rows[:limit]
        return [
            {
                "project_id": self.store.project_id,
                "object_type": row[0],
                "object_id": row[1],
                "revision_id": row[2],
                "commit_seq": int(row[3]),
                "payload": json.loads(row[4]),
                "digest": row[5],
            }
            for row in rows
        ], more

    def revisions_since(
        self,
        object_types: Iterable[str],
        object_ids: Iterable[str],
        *,
        since_seq: int,
        as_of_seq: int,
        limit: int,
    ) -> tuple[list[dict[str, Any]], bool]:
        kinds = tuple(sorted(set(object_types)))
        ids = tuple(sorted(set(object_ids)))
        if not kinds or not ids:
            return [], False
        kind_marks = ",".join("?" for _ in kinds)
        id_marks = ",".join("?" for _ in ids)
        visibility_filter = ""
        if "semantic_record" in kinds:
            visibility_filter = (
                " AND (r.type <> 'semantic_record' OR NOT EXISTS ("
                "SELECT 1 FROM semantic_record_lifecycle lifecycle"
                " WHERE lifecycle.project_id=r.project_id"
                " AND lifecycle.object_id=r.object_id"
                " AND (lifecycle.action='deleted' OR lifecycle.effective_seq<=?)))"
            )
        rows = self.store.conn.execute(
            (
                "SELECT type, object_id, revision_id, payload_json, digest, commit_seq"
                " FROM revision r WHERE project_id=? AND commit_seq>? AND commit_seq<=?"
                f" AND type IN ({kind_marks}) AND object_id IN ({id_marks})"
                f"{visibility_filter} ORDER BY commit_seq, type, object_id, ordinal LIMIT ?"
            ),
            (
                self.store.project_id,
                since_seq,
                as_of_seq,
                *kinds,
                *ids,
                *((as_of_seq,) if visibility_filter else ()),
                limit + 1,
            ),
        ).fetchall()
        more = len(rows) > limit
        rows = rows[:limit]
        return (
            [
                {
                    "project_id": self.store.project_id,
                    "object_type": row[0],
                    "object_id": row[1],
                    "revision_id": row[2],
                    "payload": json.loads(row[3]),
                    "digest": row[4],
                    "commit_seq": int(row[5]),
                }
                for row in rows
            ],
            more,
        )
