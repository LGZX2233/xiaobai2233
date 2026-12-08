"""Approval lifecycle: refresh, decide, revoke, expiry and supersession.

Owns human-only approval decisions/revocations, the generic ``decision.record``
action catalog and invalidation of approvals whose decisive inputs moved.
"""

from __future__ import annotations

import uuid
from dataclasses import replace
from typing import Any, Mapping

from ...contracts import ApprovalStatus, TaskPhase, sha256_digest
from ...contracts.dto import CommandContext, CommandReceipt, ObjectRef
from ...contracts.errors import (
    KernelError,
    approval_invalid,
    artifact_digest_mismatch,
    invalid_input,
    reference_not_found,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from .common import (
    CAP_APPROVAL,
    CAP_DELIVERY,
    CAP_DISPATCH,
    CAP_VERIFICATION,
    DECISION_ACTIONS,
    _expired_at,
    _snapshot_changed,
    _utc_now,
)


class ApprovalMixin:
    """Human approval decisions, revocation, expiry and supersession."""

    def refresh_approvals(self, ctx: CommandContext) -> CommandReceipt | None:
        """Persist supersession after decisive publication, preserving started effects.

        @param ctx Trusted project command context authorizing the publication.
        @returns The assessment receipt, or None when no approval needs an update.
        """
        capability = next(
            (
                name
                for name in (
                    "design.write",
                    "rules.publish",
                    CAP_APPROVAL,
                    CAP_DELIVERY,
                    CAP_VERIFICATION,
                    CAP_DISPATCH,
                )
                if ctx.scope.has(name)
            ),
            CAP_DISPATCH,
        )
        self._require(capability, ctx)
        moved = {}
        for approval_id in self._approval_heads():
            payload, head = self._head_payload("approval", approval_id)
            if (
                payload is None
                or head is None
                or payload.get("apply_started")
                or payload.get("status") not in {"pending", "approved"}
            ):
                continue
            snap = self._snapshot(payload["snapshot_id"])
            if snap is not None and not self._snapshot_eligible(snap):
                moved[approval_id] = {
                    "revision_id": head["revision_id"],
                    "basis": self._basis(snap["body"]),
                }
        if not moved:
            return None
        # An older assessment may have rejected after the publication committed.
        # Give the phase-aware assessment its own key so the original command
        # can be re-read while its incomplete supersession is recovered.
        suffix = "approval-validity:" + sha256_digest({"moved": moved, "task_phase_bound": True})
        trigger = ctx
        if len(ctx.idempotency_key) + len(suffix) + 1 > 128:
            # Keep existing derived keys and leave room for this suffix when
            # the triggering command used a long key.
            key = sha256_digest(ctx.idempotency_key)[:32]
            trigger = replace(ctx, idempotency_key=f"trigger-{key}")
        assessment = self._derive(trigger, suffix, moved)

        def cb(h):
            refs = []
            for approval_id in moved:
                payload, head = self._head_payload("approval", approval_id)
                if (
                    payload is None
                    or head is None
                    or payload.get("apply_started")
                    or payload.get("status") not in {"pending", "approved"}
                ):
                    continue
                snap = self._snapshot(payload["snapshot_id"])
                if snap is None or self._snapshot_eligible(snap):
                    continue
                ref = h.records.append_revision(
                    "approval",
                    approval_id,
                    {
                        **payload,
                        "status": "superseded",
                        "supersede_reason": "decisive input changed",
                        "superseded_at": _utc_now(),
                    },
                    "approval.v1",
                )
                h.records.publish_head(
                    ref, "current", expected_head_version=str(head["head_version"])
                )
                self._release_superseded_task(h, ctx, snap["body"].get("task_ref"), payload)
                h.audit(
                    "approval.superseded",
                    {"approval_id": approval_id, "snapshot_digest": snap["digest"]},
                    object_refs=[ref.to_dict()],
                )
                refs.append(ref)
            h.outcome.object_refs = tuple(refs)

        receipt = UnitOfWork(self.store, assessment, "approval.validity").execute(cb)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        return receipt

    def _release_superseded_task(self, h, ctx, task_ref, approval) -> None:
        task_id = (task_ref or {}).get("object_id")
        if not task_id:
            return
        task, head = self._head_payload("task", task_id)
        if task is None or head is None:
            return
        phase_owner = {
            (TaskPhase.APPROVAL_PENDING.value, ApprovalStatus.PENDING.value): "requested_seq",
            (TaskPhase.DELIVERING.value, ApprovalStatus.APPROVED.value): "decision_seq",
        }.get((task.get("phase"), approval.get("status")))
        # The active request or decision set the task phase in its own commit.
        # An older approval cannot move a retry or release a newer request.
        if phase_owner is not None and approval.get(phase_owner) == head["updated_seq"]:
            self._advance_task(h, ctx, task_ref, "approval.superseded")

    def decide_approval(
        self,
        ctx: CommandContext,
        approval_id: str,
        decision: str,
        snapshot_digest: str,
        *,
        is_human: bool,
        reason: str = "",
    ) -> CommandReceipt:
        replay = UnitOfWork(self.store, ctx, "approval.decide")._check_idempotency()
        if replay is not None:
            return replay
        if is_human and ctx.scope.has(CAP_APPROVAL):
            self.refresh_approvals(ctx)
        payload, _ = self._head_payload("approval", approval_id)
        if payload is None:
            raise KernelError(reference_not_found("approval not found"))
        if payload.get("status") == ApprovalStatus.PENDING.value and _expired_at(
            payload.get("expires_at")
        ):
            self._require_human(is_human)
            self._require(CAP_APPROVAL, ctx)
            self._mark_expired(ctx, approval_id)
            raise KernelError(approval_invalid("approval expired"))

        def cb(h):
            self._require_human(is_human)
            self._require(CAP_APPROVAL, ctx)
            current, cur_head = self._head_payload("approval", approval_id)
            if current is None or cur_head is None:
                raise KernelError(reference_not_found("approval not found"))
            if current.get("snapshot_digest") != snapshot_digest:
                raise KernelError(approval_invalid("snapshot digest mismatch"))
            snap = self._snapshot(current["snapshot_id"])
            eligible = snap is not None and self._snapshot_eligible(snap)
            if current.get("status") == ApprovalStatus.SUPERSEDED.value and not eligible:
                raise KernelError(
                    _snapshot_changed("decisive inputs changed since the snapshot was frozen")
                )
            t = flow.approval_transition(
                current.get("status"), decision, is_human=is_human, snapshot_eligible=eligible
            )
            if isinstance(t, flow.Rejection):
                raise KernelError(t.error)
            new = {
                **current,
                "status": t.to_state,
                "decision": decision,
                "decided_by": ctx.scope.principal_id,
                "decided_human": True,
                "decided_at": _utc_now(),
                "decision_reason": reason,
                "decision_seq": h.records.commit_seq,
            }
            r = h.records.append_revision("approval", approval_id, new, "approval.v1")
            h.records.publish_head(
                r, "current", expected_head_version=str(cur_head["head_version"])
            )
            if snap is not None and t.to_state == ApprovalStatus.APPROVED.value:
                self._advance_task(h, ctx, snap["body"].get("task_ref"), "approval.approved")
            elif snap is not None and t.to_state == ApprovalStatus.REJECTED.value:
                self._advance_task(h, ctx, snap["body"].get("task_ref"), "approval.rejected")
            h.audit(
                "approval.decided",
                payload={
                    "approval_id": approval_id,
                    "decision": decision,
                    "snapshot_digest": snapshot_digest,
                },
                object_refs=[r.to_dict()],
            )
            h.outcome.object_refs = (r,)

        return UnitOfWork(self.store, ctx, "approval.decide").execute(cb)

    def decision_record(
        self, ctx: CommandContext, payload: Mapping[str, Any], *, is_human: bool
    ) -> CommandReceipt:
        """Record the human decision that authorizes restore/share/export.

        Design 04 §9: human only, and the action decides which capability is
        required (restore.apply→project.admin, knowledge.promote→knowledge.share,
        dataset.export→dataset.export); the subject digest and target scope must
        match, and a delivery approval can never stand in for these decisions.
        """
        action = payload["action"]
        subject_kind = payload["subject_kind"]
        target_scope = payload["target_scope"]
        expected = DECISION_ACTIONS.get(action)
        if expected is None:
            raise KernelError(invalid_input(f"action {action!r} has no human decision"))

        def cb(h):
            self._require_human(is_human)
            kind, capability = expected
            if subject_kind != kind:
                raise KernelError(
                    invalid_input(f"subject_kind {subject_kind!r} does not match action {action!r}")
                )
            self._require(capability, ctx)
            if subject_kind == "dataset_export":
                if target_scope != "approved_export_sink":
                    raise KernelError(
                        invalid_input("dataset.export decisions target an approved export sink")
                    )
            elif target_scope == "approved_export_sink":
                raise KernelError(invalid_input(f"action {action!r} may not target an export sink"))
            subject_ref = ObjectRef.from_dict(payload["subject_ref"])
            self._in_project(subject_ref, "decision subject")
            row = self.store.get_revision(subject_ref)
            if row is None:
                raise KernelError(
                    reference_not_found(
                        f"decision subject {subject_ref.object_type}/{subject_ref.object_id}"
                        f"@{subject_ref.revision_id} not found"
                    )
                )
            if row["digest"] != payload["subject_digest"]:
                raise KernelError(
                    artifact_digest_mismatch(
                        "decision subject digest does not match the stored revision"
                    )
                )
            target_ref = ObjectRef.from_dict(payload["target_ref"])
            self._in_project(target_ref, "decision target")
            target = self.store.get_revision(target_ref)
            if target is None:
                raise KernelError(
                    reference_not_found("decision target description is not a stored revision")
                )
            if subject_kind == "dataset_export":
                if subject_ref.object_type != "dataset_review":
                    raise KernelError(invalid_input("export subject must be a reviewed dataset"))
                if target["payload"].get("target_scope") != target_scope or not target[
                    "payload"
                ].get("sink_id"):
                    raise KernelError(
                        invalid_input("export target must describe the approved sink")
                    )
            record = {
                "decision_id": payload.get("decision_id") or f"dec-{uuid.uuid4().hex[:12]}",
                "subject_kind": subject_kind,
                "subject_ref": subject_ref.to_dict(),
                "subject_digest": payload["subject_digest"],
                "action": action,
                "target_scope": target_scope,
                "target_ref": target_ref.to_dict(),
                "decision": payload["decision"],
                "reason": payload["reason"],
                "is_human": True,
                "decided_by": ctx.scope.principal_id,
                "decided_seq": h.records.commit_seq,
            }
            r = h.records.append_revision(
                "decision", record["decision_id"], record, "p04.decision.v1"
            )
            h.records.publish_head(r, "current")
            h.outcome.object_refs = (r,)
            h.outcome.operation_id = record["decision_id"]
            h.audit(
                "decision.recorded",
                payload={
                    "decision_id": record["decision_id"],
                    "action": action,
                    "decision": payload["decision"],
                    "target_scope": target_scope,
                },
                object_refs=[r.to_dict()],
            )

        return UnitOfWork(self.store, ctx, "decision.record").execute(cb)

    def approval_revoke(
        self,
        ctx: CommandContext,
        approval_id: str,
        snapshot_digest: str,
        *,
        is_human: bool,
        reason: str = "",
    ) -> CommandReceipt:
        payload, _ = self._head_payload("approval", approval_id)
        if payload is None:
            raise KernelError(reference_not_found("approval not found"))
        if payload.get("status") == ApprovalStatus.PENDING.value and _expired_at(
            payload.get("expires_at")
        ):
            self._require_human(is_human)
            self._require(CAP_APPROVAL, ctx)
            self._mark_expired(ctx, approval_id)
            raise KernelError(approval_invalid("approval expired"))

        def cb(h):
            self._require_human(is_human)
            self._require(CAP_APPROVAL, ctx)
            if not reason:
                raise KernelError(invalid_input("approval.revoke requires a reason"))
            current, cur_head = self._head_payload("approval", approval_id)
            if current is None or cur_head is None:
                raise KernelError(reference_not_found("approval not found"))
            if current.get("snapshot_digest") != snapshot_digest:
                raise KernelError(_snapshot_changed("approval is bound to another snapshot digest"))
            t = flow.revoke_approval(
                current.get("status"),
                is_human=is_human,
                apply_started=bool(current.get("apply_started")),
            )
            if isinstance(t, flow.Rejection):
                raise KernelError(t.error)
            new = {
                **current,
                "status": t.to_state,
                "revoke_reason": reason,
                "revoked_by": ctx.scope.principal_id,
                "revoked_at": _utc_now(),
            }
            r = h.records.append_revision("approval", approval_id, new, "approval.v1")
            h.records.publish_head(
                r, "current", expected_head_version=str(cur_head["head_version"])
            )
            snap = self._snapshot(current["snapshot_id"])
            if snap is not None:
                command = {"superseded": "approval.superseded", "revoked": "approval.revoked"}.get(
                    t.to_state
                )
                if command is not None:
                    self._advance_task(h, ctx, snap["body"].get("task_ref"), command)
            h.audit(
                "approval.revoked",
                payload={"approval_id": approval_id, "status": t.to_state, "reason": reason},
                object_refs=[r.to_dict()],
            )
            h.outcome.object_refs = (r,)

        return UnitOfWork(self.store, ctx, "approval.revoke").execute(cb)

    def _mark_expired(self, ctx: CommandContext, approval_id: str) -> None:
        exp_ctx = self._derive(ctx, f"expire:{approval_id}", approval_id)

        def cb(h):
            current, head = self._head_payload("approval", approval_id)
            if current is not None and head is not None:
                self._settle_expired_in_transaction(h, ctx, approval_id, current, head)

        receipt = UnitOfWork(self.store, exp_ctx, "approval.expire").execute(cb)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)

    def _settle_expired_in_transaction(
        self, h, ctx: CommandContext, approval_id: str, payload: dict, head: dict
    ) -> None:
        """Record an elapsed TTL inside the authorized caller's transaction."""
        if payload.get("status") != ApprovalStatus.PENDING.value:
            return
        if not _expired_at(payload.get("expires_at")):
            return
        new = {**payload, "status": ApprovalStatus.EXPIRED.value, "expired_at": _utc_now()}
        r = h.records.append_revision("approval", approval_id, new, "approval.v1")
        h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
        snap = self._snapshot(payload["snapshot_id"])
        if snap is not None:
            self._advance_task(h, ctx, snap["body"].get("task_ref"), "approval.expired")
        h.audit("approval.expired", {"approval_id": approval_id}, object_refs=[r.to_dict()])
        h.outcome.object_refs = (*h.outcome.object_refs, r)

    def settle_expired_queue(self, ctx: CommandContext) -> list[str]:
        """Explicitly settle elapsed approval TTLs and return newly expired IDs."""
        self._require(CAP_APPROVAL, ctx)
        due: list[str] = []
        for approval_id in self._approval_heads():
            payload, head = self._head_payload("approval", approval_id)
            if payload is None or head is None:
                continue
            if payload.get("status") != ApprovalStatus.PENDING.value:
                continue
            if not _expired_at(payload.get("expires_at")):
                continue
            due.append(approval_id)
        if not due:
            return []

        def cb(h):
            for approval_id in due:
                fresh_payload, fresh_head = self._head_payload("approval", approval_id)
                if fresh_payload is None or fresh_head is None:
                    continue
                self._settle_expired_in_transaction(h, ctx, approval_id, fresh_payload, fresh_head)

        uow = UnitOfWork(self.store, ctx, "approval.expire_due")
        receipt = uow.execute(cb)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        return [ref.object_id for ref in receipt.object_refs] if uow.did_commit else []

    def _supersede_approvals_for(
        self, h, ctx: CommandContext, verification_id: str, reasons: list[str]
    ) -> None:
        for approval_id in self._approval_heads():
            payload, head = self._head_payload("approval", approval_id)
            if payload is None or head is None:
                continue
            if payload.get("status") not in (
                ApprovalStatus.PENDING.value,
                ApprovalStatus.APPROVED.value,
            ):
                continue
            if payload.get("apply_started"):
                continue
            snap = self._snapshot(payload.get("snapshot_id", ""))
            if snap is None:
                continue
            referenced = {r.get("object_id") for r in snap["body"].get("verification_refs", [])}
            if verification_id not in referenced:
                continue
            new = {
                **payload,
                "status": ApprovalStatus.SUPERSEDED.value,
                "supersede_reason": "; ".join(reasons) or "decisive input changed",
                "superseded_at": _utc_now(),
            }
            r = h.records.append_revision("approval", approval_id, new, "approval.v1")
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            self._advance_task(h, ctx, snap["body"].get("task_ref"), "approval.superseded")
