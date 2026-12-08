"""Timeline-oriented read models: overview, timeline, trace and coverage.

``TimelineQueries`` is a mixin over the ledger reads, read transaction and
envelope/pagination helpers defined by the ``service.QueryService`` facade; it
is only ever instantiated through that facade.
"""

from __future__ import annotations

import json
from typing import Any

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input
from ..store.privacy import SEMANTIC_RECORD_TYPE, WORKBENCH_PRIVATE_TYPES, SemanticReadScope
from . import links
from .common import _category
from .watermarks import decode_page_token


class TimelineQueries:
    """project.overview / project.timeline / project.trace / requirements.coverage."""

    # project.overview -----------------------------------------------------
    def project_overview(
        self, *, as_of_seq: str | int | None = None, session_id: str | None = None
    ) -> dict[str, Any]:
        snapshot_only = as_of_seq is not None
        env = self._envelope(snapshot_only=snapshot_only)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            visibility = SemanticReadScope(self.store.conn, self.store.project_id, as_of, session_id)
            counts: dict[str, int] = {}
            for row in self.store.conn.execute(
                "SELECT type, COUNT(*) FROM entity WHERE created_seq<=? AND type<>? GROUP BY type",
                (as_of, SEMANTIC_RECORD_TYPE),
            ):
                if row[0] not in WORKBENCH_PRIVATE_TYPES:
                    counts[row[0]] = int(row[1])
            semantic_ids = set()
            for oid, rid in self.store.conn.execute(
                "SELECT object_id, revision_id FROM revision"
                " WHERE project_id=? AND type=? AND commit_seq<=?",
                (self.store.project_id, SEMANTIC_RECORD_TYPE, as_of),
            ):
                if oid not in semantic_ids and visibility.allows(
                    ObjectRef(self.store.project_id, SEMANTIC_RECORD_TYPE, oid, rid)
                ):
                    semantic_ids.add(oid)
            if semantic_ids:
                counts[SEMANTIC_RECORD_TYPE] = len(semantic_ids)
            phases: dict[str, int] = {}
            for object_id, _ in self._all_objects_at("task", as_of):
                latest = self._latest_revision_at("task", object_id, as_of)
                if latest is not None and latest[1].get("phase"):
                    phase = latest[1]["phase"]
                    phases[phase] = phases.get(phase, 0) + 1
            blockers = []
            blocker_open = 0
            blocker_resolved = 0
            for oid, rid, seq in self._current_heads("blocker", "current", as_of):
                body = self._payload("blocker", oid, rid) or {}
                if body.get("status") == "open":
                    blockers.append({**body, "revision_id": rid, "commit_seq": str(seq)})
                    blocker_open += 1
                else:
                    blocker_resolved += 1
            if not snapshot_only:
                legacy = self.store.conn.execute(
                    "SELECT b.blocker_id,b.task_id,b.code,b.resolution_ref FROM blocker b"
                    " WHERE b.project_id=? AND NOT EXISTS (SELECT 1 FROM entity e"
                    " WHERE e.project_id=b.project_id AND e.type='blocker'"
                    " AND e.object_id=b.blocker_id) ORDER BY b.blocker_id",
                    (self.store.project_id,),
                ).fetchall()
                legacy_open = [
                    {
                        "blocker_id": row[0],
                        "task_id": row[1],
                        "code": row[2],
                        "history_state": "unavailable",
                    }
                    for row in legacy
                    if row[3] is None
                ]
                blockers.extend(legacy_open)
                blocker_open += len(legacy_open)
                blocker_resolved += sum(1 for row in legacy if row[3] is not None)
            blockers.sort(key=lambda body: body["blocker_id"])
            watermarks = env.source_watermarks(as_of if snapshot_only else None)
            source_gaps = list(watermarks["gaps"])
            row = self.store.conn.execute(
                "SELECT COALESCE(MAX(commit_seq), 0) FROM commit_log WHERE commit_seq<=?", (as_of,)
            ).fetchone()
            last_commit = int(row[0])
            recent = sum(
                visibility.allows(ObjectRef(self.store.project_id, kind, oid, rid))
                for kind, oid, rid in self.store.conn.execute(
                    "SELECT type, object_id, revision_id FROM revision WHERE commit_seq=?",
                    (last_commit,),
                )
            )
            data = {
                "object_counts": counts,
                "phases": phases,
                "blockers": blockers,
                # Reconciles the semantics with object_counts.blocker: that
                # count is all blocker entities ever created, while ``blockers``
                # lists only the open ones. The explicit split removes the
                # "count=1 but blockers=[]" reading of a resolved blocker.
                "blocker_counts": {
                    "total": counts.get("blocker", 0),
                    "open": blocker_open,
                    "resolved": blocker_resolved,
                },
                "source_gaps": source_gaps,
                "recent_changes": recent,
                "last_commit_seq": str(last_commit),
                "completeness": "complete",
            }
            result = env.finalize(
                "project.overview",
                data,
                as_of_seq=as_of,
                watermarks=watermarks,
                required_missing=[b["code"] for b in blockers]
                + (["blocker_history_unavailable"] if snapshot_only else []),
            )
            data["completeness"] = result["completeness"]
            return result
        return {}  # pragma: no cover - the with-block always returns

    # project.timeline -----------------------------------------------------
    def project_timeline(
        self,
        object_type: str | None = None,
        *,
        as_of_seq: str | int | None = None,
        page_token: str | None = None,
        limit: int = 100,
        order: str = "desc",
        session_id: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(limit, int) or limit < 1 or limit > 1000:
            raise KernelError(invalid_input("limit must be between 1 and 1000"))
        if order not in ("asc", "desc"):
            raise KernelError(invalid_input("order must be asc or desc"))
        env = self._envelope(snapshot_only=as_of_seq is not None or page_token is not None)
        filters = {"object_type": object_type, "limit": limit, "order": order}
        if session_id is not None:
            filters["session_id"] = session_id
        with self._read_tx():
            if page_token:
                token_as_of, _ = decode_page_token(
                    page_token,
                    query="project.timeline",
                    project_id=self.store.project_id,
                    store_id=self.store.store_id,
                    filter_hash=self._filter_hash("project.timeline", filters),
                    requested_as_of=as_of_seq,
                )
                as_of_seq = token_as_of
            as_of = env.resolve_as_of(as_of_seq)
            visibility = SemanticReadScope(self.store.conn, self.store.project_id, as_of, session_id)
            items: list[dict[str, Any]] = []

            rev_sql = (
                "SELECT type, object_id, revision_id, commit_seq, ordinal FROM revision"
                " WHERE commit_seq<=?"
            )
            params: list[Any] = [as_of]
            if object_type:
                rev_sql += " AND type=?"
                params.append(object_type)
            for rtype, oid, rid, cseq, ordinal in self.store.conn.execute(rev_sql, params):
                if not visibility.allows(ObjectRef(self.store.project_id, rtype, oid, rid)):
                    continue
                items.append(
                    {
                        "kind": "revision",
                        "category": _category(rtype),
                        "commit_seq": str(cseq),
                        "object_type": rtype,
                        "object_id": oid,
                        "revision_id": rid,
                        "ordinal": int(ordinal),
                        "_sort": f"2:{int(cseq):020d}:{int(ordinal):020d}:{rtype}:{oid}:{rid}",
                    }
                )

            head_sql = (
                "SELECT type, object_id, pointer_name, commit_seq, revision_id,"
                " head_version FROM head_history WHERE commit_seq<=?"
            )
            head_params: list[Any] = [as_of]
            if object_type:
                head_sql += " AND type=?"
                head_params.append(object_type)
            for htype, oid, pointer, cseq, rid, hver in self.store.conn.execute(
                head_sql, head_params
            ):
                if not visibility.allows(ObjectRef(self.store.project_id, htype, oid, rid)):
                    continue
                items.append(
                    {
                        "kind": "head",
                        "category": _category(htype),
                        "commit_seq": str(cseq),
                        "object_type": htype,
                        "object_id": oid,
                        "pointer_name": pointer,
                        "revision_id": rid,
                        "head_version": int(hver),
                        "_sort": f"1:{int(cseq):020d}:{int(hver):020d}:{htype}:{oid}:{pointer}",
                    }
                )

            for cseq, eidx, etype, command_id, refs_json in self.store.conn.execute(
                "SELECT commit_seq, event_index, event_type, command_id, object_refs"
                " FROM audit_event WHERE commit_seq<=?",
                (as_of,),
            ):
                refs = visibility.event_refs(json.loads(refs_json) if refs_json else [])
                if refs is None:
                    continue
                if object_type and not any(
                    isinstance(r, dict) and r.get("object_type") == object_type for r in refs
                ):
                    continue
                items.append(
                    {
                        "kind": "event",
                        "category": "event",
                        "commit_seq": str(cseq),
                        "event_index": int(eidx),
                        "event_type": etype,
                        "command_id": command_id,
                        "object_refs": refs,
                        "_sort": f"0:{int(cseq):020d}:{int(eidx):020d}:{etype}:{command_id}",
                    }
                )

            items.sort(key=lambda i: str(i["_sort"]), reverse=order == "desc")
            page, next_token, as_of = self._page(
                items,
                query="project.timeline",
                filters=filters,
                as_of=as_of,
                limit=limit,
                page_token=page_token,
                ascending=order == "asc",
            )
            for item in page:
                item.pop("_sort", None)
            data = {
                "events": page,
                "count": len(page),
                "object_type": object_type,
                "order": order,
            }
            return env.finalize(
                "project.timeline", data, as_of_seq=as_of, next_page_token=next_token
            )
        return {}  # pragma: no cover

    # project.trace --------------------------------------------------------
    def project_trace(
        self,
        root_ref: dict[str, Any],
        direction: str = "both",
        max_depth: int = 3,
        *,
        as_of_seq: str | int | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        if direction not in ("incoming", "outgoing", "both"):
            raise KernelError(invalid_input("direction must be incoming/outgoing/both"))
        if not isinstance(max_depth, int) or max_depth < 1 or max_depth > 20:
            raise KernelError(invalid_input("max_depth must be between 1 and 20"))
        try:
            root = ObjectRef.from_dict(root_ref)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input("root_ref must be an object_ref")) from exc
        if root.project_id != self.store.project_id:
            raise KernelError(invalid_input("root_ref belongs to another project"))
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            graph = links.build_graph(self.store.conn, self.store.project_id, as_of, session_id=session_id)
            walked = links.walk(graph, root.to_dict(), direction=direction, max_depth=max_depth)
            data = {
                **walked,
                "node_count": len(walked["nodes"]) + 1,
                "edge_count": len(walked["edges"]),
            }
            extra_gaps: list[Any] = []
            if walked["truncated"]:
                extra_gaps.append(
                    {
                        "reason": "trace_truncated",
                        "detail": "max_depth or revision scan limit reached;"
                        " the graph is explicitly partial",
                    }
                )
            return env.finalize("project.trace", data, as_of_seq=as_of, extra_gaps=extra_gaps)
        return {}  # pragma: no cover

    # requirements.coverage ------------------------------------------------
    def requirements_coverage(
        self,
        requirement_refs: list[dict[str, Any]] | None = None,
        *,
        as_of_seq: str | int | None = None,
    ) -> dict[str, Any]:
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            if requirement_refs:
                req_ids = sorted({ObjectRef.from_dict(r).object_id for r in requirement_refs})
            else:
                req_ids = sorted(
                    oid for oid, _, _ in self._current_heads("requirement", "current", as_of)
                )
            packets = self._current_heads("execution_packet", "current", as_of)
            draft_packets = self._current_heads("execution_packet", "draft", as_of)
            referenced: dict[str, list[str]] = {rid: [] for rid in req_ids}
            draft_referenced: dict[str, list[str]] = {rid: [] for rid in req_ids}
            for packet_id, revision_id, _ in packets:
                payload = self._payload("execution_packet", packet_id, revision_id) or {}
                for ref in payload.get("requirement_refs", []):
                    oid = ref.get("object_id") if isinstance(ref, dict) else None
                    if oid in referenced and packet_id not in referenced[oid]:
                        referenced[oid].append(packet_id)
            for packet_id, revision_id, _ in draft_packets:
                payload = self._payload("execution_packet", packet_id, revision_id) or {}
                for ref in payload.get("requirement_refs", []):
                    oid = ref.get("object_id") if isinstance(ref, dict) else None
                    if oid in draft_referenced and packet_id not in draft_referenced[oid]:
                        draft_referenced[oid].append(packet_id)
            requirements: list[dict[str, Any]] = []
            not_applicable: list[str] = []
            uncovered: list[str] = []
            covered: list[str] = []
            pending_dispatch: list[str] = []
            for rid in req_ids:
                packets_for = sorted(referenced[rid])
                draft_packets_for = sorted(draft_referenced[rid])
                confirmed = self._current_revision_payload("requirement", rid, as_of)
                has_acceptance = bool(
                    confirmed and confirmed.get("acceptance_items")
                )
                if packets_for:
                    status = "covered"
                    covered.append(rid)
                elif has_acceptance:
                    # Confirmed requirement with acceptance items but no
                    # confirmed packet yet: awaiting dispatch, NOT "not
                    # applicable". The old reading made a freshly confirmed
                    # requirement look like it could never be covered.
                    status = "pending_dispatch"
                    pending_dispatch.append(rid)
                    uncovered.append(rid)
                else:
                    # Zero-link requirement: it stays in the denominator and is
                    # explicitly reported as N/A instead of being skipped.
                    status = "not_applicable"
                    not_applicable.append(rid)
                    uncovered.append(rid)
                requirements.append(
                    {
                        "object_id": rid,
                        "link_count": len(packets_for),
                        "linked_packets": packets_for,
                        "draft_linked_packets": draft_packets_for,
                        "confirmed": has_acceptance,
                        "coverage": status,
                        "not_applicable": status == "not_applicable",
                        "reason": (
                            None
                            if packets_for
                            else (
                                "awaiting_dispatch"
                                if has_acceptance
                                else "no_confirmed_acceptance"
                            )
                        ),
                    }
                )
            data = {
                "denominator": len(req_ids),
                "covered": len(covered),
                "uncovered": uncovered,
                "not_applicable": len(not_applicable),
                "not_applicable_ids": not_applicable,
                "pending_dispatch": len(pending_dispatch),
                "pending_dispatch_ids": pending_dispatch,
                "requirements": requirements,
                "as_of_seq": str(as_of),
            }
            return env.finalize("requirements.coverage", data, as_of_seq=as_of)
        return {}  # pragma: no cover

    def _current_revision_payload(
        self, object_type: str, object_id: str, as_of: int
    ) -> dict[str, Any] | None:
        row = self.store.conn.execute(
            "SELECT h.revision_id FROM head_history h"
            " WHERE h.project_id=? AND h.type=? AND h.object_id=? AND h.pointer_name='current'"
            " AND h.commit_seq<=? ORDER BY h.commit_seq DESC LIMIT 1",
            (self.store.project_id, object_type, object_id, as_of),
        ).fetchone()
        if row is None:
            return None
        return self._payload(object_type, object_id, row[0])
