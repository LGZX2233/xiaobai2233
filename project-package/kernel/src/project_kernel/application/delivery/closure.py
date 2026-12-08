"""Task closure/termination and archive sink result handling (P04/P05).

Owns the terminal task revision, archive manifest/status creation and the real
archive-sink callback that recomputes archive completeness.
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Mapping

from ...contracts import ArchiveSinkState, DeliveryState, TerminalOutcome, validate_command_payload
from ...contracts.dto import ArtifactRef, CommandContext, CommandReceipt, ObjectRef
from ...contracts.errors import (
    BlockError,
    KernelError,
    artifact_digest_mismatch,
    invalid_input,
    reference_not_found,
    required_fact_unknown,
)
from ...contracts.validation import ValidationError
from ...data.store.uow import UnitOfWork
from ...domain import delivery as delivery_rules
from ...domain import flow
from ...evidence.archive import ArchiveManifest
from ..design.references import current, validate_refs
from ..output_records import OutputRecordService
from .common import CAP_DELIVERY, CAP_DISPATCH


class ClosureMixin:
    """Task close/terminate and archive sink result handling."""

    def archive_status_for_task(self, task_id: str) -> dict[str, Any] | None:
        payload, _ = self._head_payload("archive_status", task_id)
        return payload

    def _scoped_execution_facts(self, task: ObjectRef) -> list[str]:
        """Inspect historical owner revisions: a later head cannot erase execution."""
        linked = {("task", task.object_id)}

        def related(value):
            if isinstance(value, Mapping):
                if value.get("task_id") == task.object_id:
                    return True
                if (value.get("project_id") == task.project_id
                        and (value.get("object_type"), value.get("object_id")) in linked):
                    return True
                return any(related(child) for child in value.values())
            if isinstance(value, (list, tuple)):
                return any(related(child) for child in value)
            return False

        # Packets/forms/batches remain design artifacts until a branch is used.
        for kind in ("execution_packet", "execution_flow_branch_task_form", "execution_flow_dispatch_batch"):
            for row in self.store.revision_payloads(kind):
                if related(row["payload"]):
                    linked.add((kind, row["object_id"]))
        blocked = []
        for row in self.store.revision_payloads("execution_flow_dispatch_branch"):
            body = row["payload"]
            if not related(body):
                continue
            linked.add(("execution_flow_dispatch_branch", row["object_id"]))
            if (body.get("status") != "planned" or body.get("send_status") != "not_started"
                    or body.get("cancel_status") != "none"
                    or body.get("cancel_delivery", "not_requested") != "not_requested"
                    or any(body.get(key) for key in (
                        "send_key", "events", "binding", "last_sequence", "attempt_intent_ref",
                        "attempt_ref", "cancel_requested_by", "cancel_requested_at"))):
                blocked.append("execution_flow_dispatch_branch/" + row["object_id"])
        kinds = (
            "attempt", "verification", "selection", "delivery_snapshot", "approval", "delivery",
            "output_manifest", "task_output_manifest", "output_capture", "output_cleanup_plan",
            "archive_manifest", "archive_status", "execution_flow_candidate",
            "execution_flow_comparison", "execution_flow_adoption_proposal", "execution_flow_adoption",
        )
        pending = [(kind, row) for kind in kinds for row in self.store.revision_payloads(kind)]
        # Follow exact references (and delivery's snapshot_id) in either revision
        # order, so a terminal/replaced attempt or an older snapshot still blocks.
        while True:
            remaining = []
            for kind, row in pending:
                body = row["payload"]
                if (related(body) or ("delivery_snapshot", body.get("snapshot_id")) in linked
                        or (kind in {"task_output_manifest", "archive_status"}
                            and row["object_id"] == task.object_id)):
                    linked.add((kind, row["object_id"]))
                    blocked.append(kind + "/" + row["object_id"])
                else:
                    remaining.append((kind, row))
            if len(remaining) == len(pending):
                break
            pending = remaining
        return sorted(set(blocked))

    def task_complete_scoped(self, ctx: CommandContext, payload: Mapping[str, Any]) -> CommandReceipt:
        """Normally finish a current confirmed design that has never executed."""
        def cb(h):
            self._require(CAP_DISPATCH, ctx)
            try:
                validate_command_payload("task.complete_scoped", payload, protocol_version="1.1.0")
            except (ValidationError, ValueError, TypeError) as exc:
                raise KernelError(invalid_input("invalid task.complete_scoped payload")) from exc
            task, task_row = current(self.store, payload["task_ref"], "task")
            if payload["task_ref"]["digest"] != task_row["digest"]:
                raise KernelError(artifact_digest_mismatch("scoped completion task digest differs"))
            task_body = task_row["payload"]
            transition = flow.task_transition(task_body.get("phase"), "task.complete_scoped")
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)
            if not task_body.get("packet_ref"):
                raise KernelError(reference_not_found("scoped completion requires a confirmed packet"))
            packet, packet_row = current(self.store, task_body["packet_ref"], "execution_packet")
            body = packet_row["payload"]
            try:
                validate_command_payload("dispatch.draft", body)
            except (ValidationError, ValueError, TypeError) as exc:
                raise KernelError(invalid_input("confirmed design packet is malformed")) from exc
            if not self._same_object(body.get("task_ref"), task.to_dict()):
                raise KernelError(invalid_input("confirmed packet belongs to another task"))
            validate_refs(self.store, body)
            for raw in [*body["requirement_refs"], *body["acceptance_refs"],
                        *body["rule_refs"], body["design_ref"], body["environment_ref"]]:
                _, basis = current(self.store, raw)
                if "digest" in raw and raw["digest"] != basis["digest"]:
                    raise KernelError(artifact_digest_mismatch("scoped completion basis digest differs"))
            blocked = self._scoped_execution_facts(task)
            if blocked:
                raise KernelError(invalid_input("design-only completion has execution facts: " + ", ".join(blocked)))
            task_head = self.store.get_head("task", task.object_id, "current")
            new_task = h.records.append_revision("task", task.object_id, {
                **task_body, "phase": transition.to_state,
                "terminal_outcome": TerminalOutcome.SCOPED_COMPLETE.value,
                "completion_kind": "design_only", "flow_scope": payload["flow_scope"],
                "scope_reason": payload["reason"], "unsettled_refs": [],
            }, "task.v1", parent_ref=task)
            h.records.publish_head(new_task, "current", expected_head_version=str(task_head["head_version"]))
            h.audit("task.scoped_completed", payload={
                "task_id": task.object_id, "completion_kind": "design_only",
                "flow_scope": payload["flow_scope"], "reason": payload["reason"],
                "packet_ref": packet.to_dict(),
            }, object_refs=[new_task.to_dict(), packet.to_dict()])
            h.outcome.object_refs = (new_task, packet)
        return UnitOfWork(self.store, ctx, "task.complete_scoped").execute(cb)

    def task_close(
        self,
        ctx: CommandContext,
        task_ref: Any,
        applied_operation_ref: Any,
        *,
        required_sinks: Iterable[str] = ("exports",),
        source_flushed: bool = True,
    ) -> CommandReceipt:
        task = ObjectRef.from_dict(task_ref) if isinstance(task_ref, Mapping) else task_ref
        operation = (
            ObjectRef.from_dict(applied_operation_ref)
            if isinstance(applied_operation_ref, Mapping)
            else applied_operation_ref
        )

        def cb(h):
            self._require(CAP_DELIVERY, ctx)
            self._exact_revision(task.to_dict(), kind="task")
            self._exact_revision(operation.to_dict(), kind="delivery")
            op, _ = self._head_payload("delivery", operation.object_id)
            if op is None:
                raise KernelError(reference_not_found("applied operation not found"))
            if op.get("status") != DeliveryState.APPLIED.value:
                raise KernelError(
                    BlockError(
                        "APPROVAL_INVALID",
                        f"operation is {op.get('status')}, not applied",
                        category="business",
                        recovery_action="settle the delivery first",
                    )
                )
            snap = self._snapshot(op["snapshot_id"])
            if snap is None:
                raise KernelError(reference_not_found("snapshot not found"))
            if not self._same_object(snap["body"]["task_ref"], task.to_dict()):
                raise KernelError(invalid_input("delivery belongs to another task"))
            problem = self._evidence_problem(snap["body"])
            if problem is not None:
                raise KernelError(problem)
            task_payload, task_head = self._head_payload("task", task.object_id)
            if task_payload is None or task_head is None:
                raise KernelError(reference_not_found("task not found"))
            transition = flow.task_transition(task_payload.get("phase"), "task.close")
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)

            body = snap["body"]
            artifacts = tuple(
                ArtifactRef(
                    a["artifact_id"], a["sha256"], a["size_bytes"], a["media_type"], a["required"]
                )
                for a in body.get("artifacts", [])
            )
            sinks = tuple(required_sinks)
            manifest = ArchiveManifest(
                manifest_id=f"archive-{operation.object_id}",
                snapshot_digest=snap["digest"],
                delivery_operation_refs=(operation.object_id,),
                artifacts=artifacts,
                required_sinks=sinks,
            )
            manifest_ref = h.records.append_revision(
                "archive_manifest", manifest.manifest_id, manifest.body(), "archive_manifest.v1"
            )
            h.records.publish_head(manifest_ref, "current")
            from ...data.queries.watermarks import ReadEnvelope

            watermarks = ReadEnvelope(
                self.store.conn, self.store.project_id, self.store.store_id
            ).source_watermarks()
            sources_ready = source_flushed and watermarks["data_state"] in {"ok", "no_data"}
            overall = delivery_rules.archive_overall(sinks, {}, source_flushed=sources_ready)
            archive_ref = h.records.append_revision(
                "archive_status",
                task.object_id,
                {
                    "task_id": task.object_id,
                    "manifest_ref": manifest_ref.to_dict(),
                    "manifest_digest": manifest.digest(),
                    "required_sinks": list(sinks),
                    "sink_states": {},
                    "source_flushed": sources_ready,
                    "overall": overall,
                    "source_collection_requested": source_flushed,
                    "source_watermarks": watermarks,
                    "source_check_seq": str(h.records.commit_seq),
                    "source_flush_basis": "local_observation_only",
                    "closed": True,
                    "created_seq": h.records.commit_seq,
                },
                "archive_status.v1",
            )
            h.records.publish_head(archive_ref, "current")
            h.outbox.enqueue(
                "archive",
                manifest.manifest_id,
                "archive.export",
                payload_ref=json.dumps(manifest_ref.to_dict(), ensure_ascii=False),
            )

            output_ref = OutputRecordService(self.store).close_task(
                h, task, adopted_records=(body,)
            )
            output_fields = {"output_manifest_ref": output_ref.to_dict()} if output_ref else {}

            new_task = h.records.append_revision(
                "task",
                task.object_id,
                {
                    **task_payload,
                    "phase": transition.to_state,
                    "terminal_outcome": "delivered",
                    **output_fields,
                    "applied_operation_ref": operation.to_dict(),
                    "archive_manifest_ref": manifest_ref.to_dict(),
                    "archive_overall": overall,
                },
                "task.v1",
            )
            h.records.publish_head(
                new_task, "current", expected_head_version=str(task_head["head_version"])
            )
            h.audit(
                "task.closed",
                payload={
                    "task_id": task.object_id,
                    "operation_id": operation.object_id,
                    "archive_overall": overall,
                },
                object_refs=[new_task.to_dict(), manifest_ref.to_dict()],
            )
            h.outcome.object_refs = (new_task, manifest_ref, archive_ref) + (
                (output_ref,) if output_ref else ()
            )

        return UnitOfWork(self.store, ctx, "task.close").execute(cb)

    def task_terminate(
        self,
        ctx: CommandContext,
        task_ref: Any,
        outcome: str,
        reason: str,
        unsettled_refs: Iterable[Any] = (),
    ) -> CommandReceipt:
        task = ObjectRef.from_dict(task_ref) if isinstance(task_ref, Mapping) else task_ref

        def cb(h):
            self._require(CAP_DISPATCH, ctx)
            if outcome not in ("terminated", "cancelled"):
                raise KernelError(invalid_input(f"unknown outcome {outcome!r}"))
            if not reason:
                raise KernelError(invalid_input("task.terminate requires a reason"))
            task_payload, task_head = self._head_payload("task", task.object_id)
            if task_payload is None or task_head is None:
                raise KernelError(reference_not_found("task not found"))
            if flow.closed_is_terminal(task_payload.get("phase")):
                raise KernelError(invalid_input("task is already closed"))

            # active attempts must be settled; the caller's self-report is ignored
            active: list[str] = []
            for attempt_id in self._attempt_heads():
                ap, _ = self._head_payload("attempt", attempt_id)
                if not ap:
                    continue
                ref = ap.get("task_ref") or {}
                if not isinstance(ref, Mapping) or ref.get("object_id") != task.object_id:
                    continue
                if not flow.attempt_is_terminal(ap.get("status", "unknown")):
                    active.append(attempt_id)
            if active:
                raise KernelError(
                    required_fact_unknown(f"active attempts not settled: {sorted(active)}")
                )

            # the service queries the real delivery state itself
            blocked: list[str] = []
            settled: list[dict[str, Any]] = []
            unclaimed: list[str] = []
            for operation_id in self._delivery_heads():
                op, op_head = self._head_payload("delivery", operation_id)
                if not op or op.get("task_id") != task.object_id:
                    continue
                state = op.get("status")
                if state == DeliveryState.CLAIMED.value:
                    unclaimed.append(operation_id)
                    r = h.records.append_revision(
                        "delivery",
                        operation_id,
                        {
                            **op,
                            "status": DeliveryState.PREPARED.value,
                            "apply_blocked": True,
                            "unclaim_reason": "task.terminate",
                        },
                        "delivery.v1",
                    )
                    h.records.publish_head(
                        r, "current", expected_head_version=str(op_head["head_version"])
                    )
                    settled.append({"operation_id": operation_id, "status": "prepared"})
                elif state in (DeliveryState.APPLYING.value, DeliveryState.UNKNOWN.value):
                    blocked.append(operation_id)
                else:
                    settled.append({"operation_id": operation_id, "status": state})
            if blocked:
                raise KernelError(
                    BlockError(
                        "EXTERNAL_OUTCOME_UNKNOWN",
                        f"delivery still in flight: {sorted(blocked)}",
                        retryable=True,
                        category="infrastructure",
                        recovery_action="delivery.reconcile",
                    )
                )

            transition = flow.task_transition(task_payload.get("phase"), "task.terminate")
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)
            output_ref = OutputRecordService(self.store).close_task(h, task)
            output_fields = {"output_manifest_ref": output_ref.to_dict()} if output_ref else {}
            new_task = h.records.append_revision(
                "task",
                task.object_id,
                {
                    **task_payload,
                    "phase": transition.to_state,
                    "terminal_outcome": outcome,
                    **output_fields,
                    "terminate_reason": reason,
                    "unsettled_refs": [self._ref_dict(r) for r in unsettled_refs],
                    "settled_deliveries": settled,
                    "unclaimed_operations": unclaimed,
                },
                "task.v1",
            )
            h.records.publish_head(
                new_task, "current", expected_head_version=str(task_head["head_version"])
            )
            h.audit(
                "task.terminated",
                payload={"task_id": task.object_id, "outcome": outcome, "reason": reason},
                object_refs=[new_task.to_dict()],
            )
            h.outcome.object_refs = (new_task,) + ((output_ref,) if output_ref else ())

        return UnitOfWork(self.store, ctx, "task.terminate").execute(cb)

    def record_sink_result(
        self,
        ctx: CommandContext,
        task_id: str,
        sink_id: str,
        state: str,
        *,
        digest: str = "",
        locator: str | None = None,
        source_flushed: bool | None = None,
        verified: bool = False,
    ) -> CommandReceipt:
        """Callback for a real archive sink (P05); recomputes archive completeness."""

        def cb(h):
            self._require(CAP_DELIVERY, ctx)
            status, head = self._head_payload("archive_status", task_id)
            if status is None or head is None:
                raise KernelError(reference_not_found("no archive status for task"))
            if sink_id not in status.get("required_sinks", []):
                raise KernelError(invalid_input(f"sink {sink_id!r} is not required"))
            if state not in tuple(s.value for s in ArchiveSinkState):
                raise KernelError(invalid_input(f"unknown sink state {state!r}"))
            manifest = self._exact_revision(status["manifest_ref"], kind="archive_manifest")
            if state == "succeeded" and (digest != manifest["digest"] or verified is not True):
                raise KernelError(
                    artifact_digest_mismatch(
                        "archive success requires the pinned manifest digest and verified receipt"
                    )
                )
            sink_states = {**status.get("sink_states", {}), sink_id: state}
            requested = (
                status.get("source_collection_requested", status.get("source_flushed", False))
                if source_flushed is None
                else source_flushed
            )
            from ...data.queries.watermarks import ReadEnvelope

            watermarks = ReadEnvelope(
                self.store.conn, self.store.project_id, self.store.store_id
            ).source_watermarks()
            flushed = requested and watermarks["data_state"] in {"ok", "no_data"}
            overall = delivery_rules.archive_overall(
                status["required_sinks"], sink_states, source_flushed=flushed
            )
            new = {
                **status,
                "source_watermarks": watermarks,
                "source_collection_requested": requested,
                "source_check_seq": str(h.records.commit_seq),
                "source_flush_basis": "local_observation_only",
                "sink_states": sink_states,
                "source_flushed": flushed,
                "overall": overall,
                "receipts": {
                    **status.get("receipts", {}),
                    sink_id: {
                        "state": state,
                        "digest": digest,
                        "locator": locator,
                        "verified": verified is True,
                        "recorded_seq": h.records.commit_seq,
                    },
                },
                "updated_seq": h.records.commit_seq,
            }
            r = h.records.append_revision("archive_status", task_id, new, "archive_status.v1")
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            h.outcome.object_refs = (r,)

        return UnitOfWork(self.store, ctx, "archive.export").execute(cb)
