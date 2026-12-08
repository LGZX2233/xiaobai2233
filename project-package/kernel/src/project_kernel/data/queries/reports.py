"""Operational reports: approvals queue, environment report and archive status.

``ReportQueries`` is a mixin over the ledger reads, read transaction and
envelope/pagination helpers defined by the ``service.QueryService`` facade.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ...contracts import sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, reference_not_found
from .common import _APPROVAL_STATUSES, _normalize_fact
from .watermarks import decode_page_token


def _timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def _remaining_seconds(expires_at: Any, *, evaluated_at: datetime | None = None) -> int | None:
    """Read-only TTL math at the request time or a fixed commit timestamp."""
    expiry = _timestamp(expires_at)
    if expiry is None:
        return None
    return int((expiry - (evaluated_at or datetime.now(timezone.utc))).total_seconds())


class ReportQueries:
    """approvals.queue / environment.report / archive.status."""

    # approvals.queue ------------------------------------------------------
    def approvals_queue(
        self,
        status: str | None = None,
        *,
        as_of_seq: str | int | None = None,
        page_token: str | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        if status is not None and status not in _APPROVAL_STATUSES:
            raise KernelError(invalid_input(f"unknown approval status {status!r}"))
        if not isinstance(limit, int) or limit < 1 or limit > 1000:
            raise KernelError(invalid_input("limit must be between 1 and 1000"))
        env = self._envelope(snapshot_only=as_of_seq is not None or page_token is not None)
        with self._read_tx():
            if page_token:
                token_as_of, _ = decode_page_token(
                    page_token,
                    query="approvals.queue",
                    project_id=self.store.project_id,
                    store_id=self.store.store_id,
                    filter_hash=self._filter_hash(
                        "approvals.queue", {"status": status, "limit": limit}
                    ),
                    requested_as_of=as_of_seq,
                )
                as_of_seq = token_as_of
            as_of = env.resolve_as_of(as_of_seq)
            if as_of_seq is None:
                evaluated_at = datetime.now(timezone.utc)
            else:
                commit = self.store.conn.execute(
                    "SELECT committed_at FROM commit_log WHERE commit_seq=?", (as_of,)
                ).fetchone()
                evaluated_at = _timestamp(commit[0]) if commit is not None else None
            queue: list[dict[str, Any]] = []
            for approval_id, revision_id, commit_seq in self._current_heads(
                "approval", "current", as_of
            ):
                payload = self._payload("approval", approval_id, revision_id) or {}
                head_row = self.store.conn.execute(
                    "SELECT head_version FROM head_history WHERE project_id=? AND type='approval' AND object_id=? AND pointer_name='current' AND commit_seq<=? ORDER BY commit_seq DESC LIMIT 1",
                    (self.store.project_id, approval_id, as_of),
                ).fetchone()
                entry = {
                    "approval_id": approval_id,
                    "snapshot_id": payload.get("snapshot_id"),
                    "snapshot_digest": (payload.get("snapshot_digest") or payload.get("digest")),
                    "status": payload.get("status"),
                    "head_version": str(head_row[0]) if head_row else "0",
                    "expires_at": payload.get("expires_at"),
                    "commit_seq": str(commit_seq),
                    "_sort": f"{str(payload.get('snapshot_id') or ''):>32}:{approval_id}",
                }
                # Human-readable context: who asked, for what, and where it
                # stands. Missing snapshot/task context stays None instead of
                # being invented.
                entry["requested_by"] = payload.get("requested_by")
                entry["requested_seq"] = (
                    str(payload["requested_seq"]) if payload.get("requested_seq") is not None else None
                )
                entry["apply_started"] = bool(payload.get("apply_started"))
                for decision_key in (
                    "decision",
                    "decided_by",
                    "decided_at",
                    "decision_reason",
                    "revoke_reason",
                    "supersede_reason",
                    "expired_at",
                ):
                    if payload.get(decision_key) is not None:
                        entry[decision_key] = payload[decision_key]
                # E2 (20261027-phase1-evidence-review): what a human needs in
                # order to decide — the frozen evidence list, the risk
                # surfaced by the bound verification reports, and who is
                # waiting. Missing context stays empty instead of invented.
                entry["evidence"] = []
                entry["risks"] = []
                entry["requirement_refs"] = []
                entry["waiters"] = {
                    "requested_by": entry.get("requested_by"),
                    "requested_seq": entry.get("requested_seq"),
                    "task_title": None,
                }
                snapshot = self._approval_snapshot(payload.get("snapshot_id"), as_of)
                if snapshot is not None:
                    body = snapshot.get("body", {})
                    entry["task_ref"] = body.get("task_ref")
                    entry["task_title"] = self._task_title(body.get("task_ref"), as_of)
                    entry["waiters"]["task_title"] = entry["task_title"]
                    entry["selected_attempt_ref"] = body.get("selected_attempt_ref")
                    entry["candidate_digest"] = body.get("candidate_digest")
                    entry["delivery"] = body.get("delivery")
                    verification_refs = body.get("verification_refs") or []
                    entry["verification_count"] = len(verification_refs)
                    entry["verification_refs"] = verification_refs
                    entry["snapshot_commit_seq"] = str(snapshot.get("created_seq"))
                    entry["evidence"] = [
                        a for a in (body.get("artifacts") or []) if isinstance(a, dict)
                    ]
                    entry["requirement_refs"] = body.get("requirement_refs") or []
                    risks = entry["risks"]
                    for vref in verification_refs:
                        if (
                            not isinstance(vref, dict)
                            or not vref.get("object_id")
                            or vref.get("project_id", self.store.project_id) != self.store.project_id
                        ):
                            continue
                        if vref.get("revision_id"):
                            exact = self.store.get_revision(
                                ObjectRef(self.store.project_id, "verification",
                                          vref["object_id"], vref["revision_id"]),
                                as_of_seq=as_of,
                            )
                            vrow = exact["payload"] if exact is not None else None
                        else:
                            latest = self._latest_revision_at(
                                "verification", vref["object_id"], as_of
                            )
                            vrow = latest[1] if latest else None
                        if not vrow:
                            continue
                        risks.append(
                            {
                                "verification_id": vref["object_id"],
                                "complete": vrow.get("complete"),
                                "incomplete_reasons": list(vrow.get("incomplete_reasons") or []),
                                "reasons": list(vrow.get("reasons") or []),
                            }
                        )
                expires_at = payload.get("expires_at")
                if not expires_at:
                    entry["ttl"] = {
                        "expires_at": None,
                        "state": "never",
                        "remaining_seconds": None,
                    }
                else:
                    remaining = (
                        _remaining_seconds(expires_at, evaluated_at=evaluated_at)
                        if evaluated_at is not None else None
                    )
                    if remaining is None:
                        entry["ttl"] = {
                            "expires_at": expires_at,
                            "state": "unknown",
                            "remaining_seconds": None,
                        }
                    elif remaining <= 0:
                        entry["ttl"] = {
                            "expires_at": expires_at,
                            "state": "elapsed",
                            "remaining_seconds": 0,
                        }
                    else:
                        entry["ttl"] = {
                            "expires_at": expires_at,
                            "state": "active",
                            "remaining_seconds": remaining,
                        }
                if status is not None and entry["status"] != status:
                    continue
                queue.append(entry)
            queue.sort(key=lambda e: str(e["_sort"]), reverse=True)
            page, next_token, as_of = self._page(
                queue,
                query="approvals.queue",
                filters={"status": status, "limit": limit},
                as_of=as_of,
                limit=limit,
                page_token=page_token,
            )
            for entry in page:
                entry.pop("_sort", None)
            data = {
                "queue": page,
                "count": len(page),
                "status_filter": status,
                "pending_count": sum(1 for e in queue if e["status"] == "pending"),
            }
            return env.finalize(
                "approvals.queue", data, as_of_seq=as_of, next_page_token=next_token
            )
        return {}  # pragma: no cover

    def _approval_snapshot(
        self, snapshot_id: str | None, as_of: int
    ) -> dict[str, Any] | None:
        """The frozen delivery snapshot body behind an approval, if present."""
        if not snapshot_id:
            return None
        head = self.store.conn.execute(
            "SELECT revision_id FROM head_history WHERE project_id=? AND type='delivery_snapshot'"
            " AND object_id=? AND pointer_name='current' AND commit_seq<=?"
            " ORDER BY commit_seq DESC LIMIT 1",
            (self.store.project_id, snapshot_id, as_of),
        ).fetchone()
        if head is None:
            return None
        return self._payload("delivery_snapshot", snapshot_id, head[0])

    def _task_title(self, task_ref: Any, as_of: int) -> str | None:
        """Best-effort task title for an approval queue entry; None if unreadable."""
        if not isinstance(task_ref, dict):
            return None
        object_id = task_ref.get("object_id")
        if not object_id:
            return None
        latest = self._latest_revision_at("task", object_id, as_of)
        if latest is None:
            return None
        payload = latest[1]
        return payload.get("title") or payload.get("display_name")

    # environment.report ---------------------------------------------------
    def environment_report(
        self, task_ref: dict[str, Any], *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        task = ObjectRef.from_dict(task_ref)
        if task.project_id != self.store.project_id:
            raise KernelError(invalid_input("task_ref belongs to another project"))
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            snapshot: dict[str, Any] | None = None
            snapshot_seq = -1
            for object_type in ("environment_snapshot", "environment_probe"):
                for _, _, payload, cseq, _ in self._revisions_at(object_type, as_of):
                    tref = payload.get("task_ref")
                    if (
                        isinstance(tref, dict) and tref.get("object_id") == task.object_id
                    ) or payload.get("task_id") == task.object_id:
                        if cseq >= snapshot_seq:
                            snapshot, snapshot_seq = payload, cseq
            if snapshot is None:
                # No probe recorded yet: absence of data, never merged with failure.
                data = {
                    "task_ref": task.to_dict(),
                    "data_state": "no_data",
                    "snapshot": None,
                    "facts": [],
                    "satisfied": [],
                    "missing": [],
                    "unknown": [],
                    "too_old": [],
                    "not_checked": [],
                    "checked_at": None,
                    "freshness_state": "unknown",
                }
                return env.finalize("environment.report", data, as_of_seq=as_of)
            failed = snapshot.get("state") in ("failed", "error") or bool(
                snapshot.get("probe_error")
            )
            facts = snapshot.get("requirements") or snapshot.get("facts") or []
            buckets: dict[str, list[dict[str, Any]]] = {
                "satisfied": [],
                "missing": [],
                "unknown": [],
                "too_old": [],
                "not_checked": [],
            }
            normalized: list[dict[str, Any]] = []
            for fact in facts:
                entry = _normalize_fact(fact)
                normalized.append(entry)
                buckets[entry["state"]].append(entry)
            checked_at = snapshot.get("checked_at") or snapshot.get("probed_at")
            extra_gaps: list[Any] = []
            if failed:
                data_state = "source_failed"
                extra_gaps.append(
                    {
                        "reason": "environment_probe_failed",
                        "detail": snapshot.get("probe_error")
                        or snapshot.get("error")
                        or "probe failed without requirement facts",
                    }
                )
            else:
                data_state = "ok" if facts else "no_data"
            data = {
                "task_ref": task.to_dict(),
                "data_state": data_state,
                "snapshot": snapshot,
                "facts": normalized,
                "satisfied": buckets["satisfied"],
                "missing": buckets["missing"],
                "unknown": buckets["unknown"],
                "too_old": buckets["too_old"],
                "not_checked": buckets["not_checked"],
                "checked_at": checked_at,
                "freshness_state": "fresh" if (checked_at and not failed) else "unknown",
            }
            return env.finalize("environment.report", data, as_of_seq=as_of, extra_gaps=extra_gaps)
        return {}  # pragma: no cover

    # archive.status -------------------------------------------------------
    def archive_status(
        self, manifest_ref: dict[str, Any] | None = None, *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        manifest_id = None
        requested = None
        if manifest_ref is not None:
            requested = ObjectRef.from_dict(manifest_ref)
            if (
                requested.project_id != self.store.project_id
                or requested.object_type != "archive_manifest"
            ):
                raise KernelError(invalid_input("manifest must belong to this project's archive"))
            manifest_id = requested.object_id
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            snapshot_only = as_of_seq is not None
            requested_row = (
                self.store.get_revision(requested, as_of_seq=as_of)
                if requested is not None else None
            )
            if requested is not None and requested_row is None:
                raise KernelError(
                    reference_not_found(
                        "archive manifest revision is not present at the requested watermark"
                    )
                )
            manifests = {}
            required_sinks_by_manifest = {}
            if requested_row is not None:
                required_sinks_by_manifest[manifest_id] = requested_row["payload"].get(
                    "required_sinks", []
                )
                manifests[manifest_id] = {
                    "manifest_id": manifest_id,
                    "commit_seq": str(requested_row["commit_seq"]),
                    "digest": requested_row["digest"],
                    "manifest_ref": requested.to_dict(),
                }
            for oid, rid, seq in self._current_heads("archive_manifest", "current", as_of):
                if requested is not None:
                    continue
                body = self._payload("archive_manifest", oid, rid) or {}
                required_sinks_by_manifest[oid] = body.get("required_sinks", [])
                manifests[oid] = {
                    "manifest_id": oid,
                    "commit_seq": str(seq),
                    "digest": sha256_digest(body),
                    "manifest_ref": ObjectRef(
                        self.store.project_id, "archive_manifest", oid, rid
                    ).to_dict(),
                }
            legacy_manifests = set()
            for oid, digest, seq in self.store.conn.execute(
                "SELECT manifest_id,digest,commit_seq FROM archive_manifest"
                " WHERE project_id=? AND commit_seq<=?",
                (self.store.project_id, as_of),
            ):
                if manifest_id is None or manifest_id == oid:
                    legacy_manifests.add(oid)
                    manifests.setdefault(
                        oid, {"manifest_id": oid, "digest": digest, "commit_seq": str(seq)}
                    )
            sinks = {}
            sink_sequences = {}
            deliveries = []
            archive_states = []

            def save_sink(mid, receipt, commit_seq=0):
                if manifest_id is not None and mid != manifest_id:
                    return
                expected_digest = manifests.get(mid, {}).get("digest")
                if (
                    requested is not None
                    and receipt.get("digest") is not None
                    and receipt["digest"] != expected_digest
                ):
                    return
                if receipt.get("state") == "succeeded" and (
                    expected_digest is None
                    or receipt.get("digest") != expected_digest
                    or receipt.get("verified") is not True
                ):
                    receipt = {
                        **receipt,
                        "state": "unknown",
                        "reported_state": "succeeded",
                        "error": "archive receipt verification unavailable",
                    }
                sid = receipt.get("sink_id")
                if mid and sid and commit_seq >= sink_sequences.get((mid, sid), -1):
                    sinks[(mid, sid)] = {**receipt, "manifest_id": mid}
                    sink_sequences[(mid, sid)] = commit_seq

            for oid, rid, seq in self._current_heads("delivery", "current", as_of):
                body = self._payload("delivery", oid, rid) or {}
                receipt = body.get("sink_receipt")
                if requested is None or (
                    manifest_id == oid
                    and isinstance(receipt, dict)
                    and receipt.get("digest") == requested_row["digest"]
                ):
                    deliveries.append(
                        {
                            "operation_id": oid,
                            "status": body.get("status"),
                            "sink_receipt": body.get("sink_receipt"),
                            "commit_seq": str(seq),
                        }
                    )
                if isinstance(body.get("sink_receipt"), dict):
                    save_sink(
                        body["sink_receipt"].get("manifest_id") or oid, body["sink_receipt"], seq
                    )
            for oid, rid, seq in self._current_heads("archive_status", "current", as_of):
                body = self._payload("archive_status", oid, rid) or {}
                mid = (body.get("manifest_ref") or {}).get("object_id")
                if requested is not None and body.get("manifest_ref") != requested.to_dict():
                    continue
                archive_states.append({**body, "revision_id": rid, "commit_seq": str(seq)})
                for sid, state in body.get("sink_states", {}).items():
                    save_sink(
                        mid,
                        {**body.get("receipts", {}).get(sid, {}), "sink_id": sid, "state": state},
                        seq,
                    )
                for sid in body.get("required_sinks", []):
                    if (mid, sid) not in sinks:
                        save_sink(mid, {"sink_id": sid, "state": "pending"}, seq)
            for oid, rid, seq in self._current_heads("evidence_operation", "current", as_of):
                body = self._payload("evidence_operation", oid, rid) or {}
                if body.get("command", "").startswith("archive.") and isinstance(
                    body.get("sink_receipt"), dict
                ):
                    if (
                        requested is not None
                        and body.get("payload", {}).get("manifest_ref") != requested.to_dict()
                    ):
                        continue
                    mid = (body.get("payload", {}).get("manifest_ref") or {}).get("object_id")
                    save_sink(mid, body["sink_receipt"], seq)
            required_missing = []
            if snapshot_only:
                # The old sink table has no commit sequence. Its current rows
                # cannot determine the presence or state of a historical sink.
                if manifest_id is None or legacy_manifests:
                    required_missing.append("sink_history_unavailable")
            else:
                for mid, sid, state, digest, error in self.store.conn.execute(
                    "SELECT manifest_id,sink,state,digest,error FROM sink_receipt WHERE project_id=?",
                    (self.store.project_id,),
                ):
                    if manifest_id is not None and manifest_id != mid:
                        continue
                    if (mid, sid) in sinks:
                        continue
                    save_sink(
                        mid,
                        {
                            "sink_id": sid,
                            "state": state,
                            "digest": digest,
                            "error": error,
                            "history_state": "unavailable",
                        },
                    )
            for mid, required in required_sinks_by_manifest.items():
                for sid in required:
                    if (mid, sid) not in sinks:
                        save_sink(mid, {"sink_id": sid, "state": "pending"})
            partial = [sink for sink in sinks.values() if sink.get("state") != "succeeded"]
            gaps = [
                {
                    "reason": "archive_partial",
                    "manifest_id": sink["manifest_id"],
                    "sink_id": sink["sink_id"],
                    "error_code": "ARCHIVE_PARTIAL",
                }
                for sink in partial
            ]
            source_partial = [
                state for state in archive_states if state.get("source_flushed") is not True
            ]
            gaps.extend(
                {
                    "reason": "archive_source_incomplete",
                    "manifest_id": state["manifest_ref"]["object_id"],
                    "source_flush_basis": state.get("source_flush_basis", "unavailable"),
                    "error_code": "ARCHIVE_PARTIAL",
                }
                for state in source_partial
            )
            meta = self.store.get_project_meta() or {}
            data = {
                "manifest_id": manifest_id,
                "manifests": list(manifests.values()),
                "sinks": list(sinks.values()),
                "archive_states": archive_states,
                "main_store": {
                    "store_id": self.store.store_id,
                    "project_id": self.store.project_id,
                    "schema_version": meta.get("schema_version"),
                    "as_of_seq": str(as_of),
                },
                "session_flush": {
                    "state": "not_configured",
                    "detail": "no host flush proof persisted; local observations do not prove host flush",
                },
                "deliveries": deliveries,
                "partial": bool(partial) or bool(source_partial) or bool(required_missing),
                "errors": [
                    {
                        "code": "ARCHIVE_PARTIAL",
                        "manifest_id": sink["manifest_id"],
                        "sink_id": sink["sink_id"],
                        "error": sink.get("error"),
                    }
                    for sink in partial
                ],
            }
            return env.finalize(
                "archive.status",
                data,
                as_of_seq=as_of,
                extra_gaps=gaps,
                required_missing=required_missing,
            )
