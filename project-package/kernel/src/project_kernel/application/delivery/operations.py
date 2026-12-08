"""Delivery operations: claim, apply-start, apply, settle and reconciliation.

Owns the external-effect boundary: delivery target/provider checks, manifest
construction, effect observation and normalisation, blocker bookkeeping and the
reconcile state machine. Repeating an in-flight write requires an explicit
provider guarantee; unknown operations are never replayed.
"""

from __future__ import annotations

from typing import Any, Mapping

from ...contracts import ApprovalStatus, DeliveryState, EffectStatus, sha256_digest
from ...contracts.dto import (
    ArtifactRef,
    CommandContext,
    CommandReceipt,
    EffectReceipt,
)
from ...contracts.errors import (
    BlockError,
    KernelError,
    approval_invalid,
    artifact_digest_mismatch,
    capability_unavailable,
    invalid_input,
    permission_denied,
    reference_not_found,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ...domain.delivery.effect_class import IDEMPOTENT_REPLAY
from ...evidence.archive import ArchiveManifest
from ...internal.delivery_provider_ports import DeliveryPreWriteRefusal
from .common import (
    _TERMINAL_DELIVERY,
    CAP_DELIVERY,
    _expired_at,
    _new_id,
    _snapshot_changed,
    _utc_in,
    _utc_now,
)

#: Structured error evidence (walkthrough D5/B4): an exception is never reduced
#: to ``type(exc).__name__``; the record carries type + truncated message + the
#: stage where it happened, so postmortems can tell provider failures apart.
_ERROR_MESSAGE_LIMIT = 300

#: Observation tri-state for external effects (walkthrough D5). Records expose
#: ``observation_status`` so "the observation itself failed" (unknown with error
#: evidence) is distinguishable from "confirmed present/absent" on the record.
OBSERVATION_CONFIRMED_APPLIED = "confirmed_applied"
OBSERVATION_CONFIRMED_ABSENT = "confirmed_absent"
OBSERVATION_UNKNOWN = "unknown"


def _error_evidence(exc: BaseException, stage: str) -> dict[str, str]:
    """Whitelist-shaped evidence dict: type + truncated message + stage.

    Kernel errors additionally keep their durable code (it is the machine
    readable part a postmortem or recovery path matches on).
    """
    message = " ".join(str(exc).split())
    evidence = {
        "type": type(exc).__name__,
        "message": message[:_ERROR_MESSAGE_LIMIT],
        "stage": stage,
    }
    if isinstance(exc, KernelError):
        evidence["code"] = exc.error.code
    return evidence


def _observation_status(effect: EffectReceipt) -> str:
    """Map an effect receipt to the record-level observation tri-state."""
    if effect.status == EffectStatus.APPLIED.value:
        return OBSERVATION_CONFIRMED_APPLIED
    if effect.status == EffectStatus.ABSENT_FINAL.value:
        # reconcile downgrades non-terminal absence to unknown before settle,
        # so ABSENT_FINAL here always carries terminal or fence evidence.
        return OBSERVATION_CONFIRMED_ABSENT
    return OBSERVATION_UNKNOWN


class OperationMixin:
    """Claim/apply/settle/reconcile commands and effect handling."""

    def _delivery_target(self, snapshot: Mapping[str, Any]) -> Mapping[str, Any]:
        """Resolve the target revision pinned by the unchanged frozen body."""
        if sha256_digest(snapshot["body"]) != snapshot["digest"]:
            raise KernelError(_snapshot_changed("frozen snapshot body digest differs"))
        raw = snapshot["body"]["delivery"]["target_ref"]
        row = self._exact_revision(raw, kind="delivery_target")
        key = ":".join(
            raw[name] for name in ("project_id", "object_type", "object_id", "revision_id")
        )
        expected = snapshot["reference_digests"].get(key)
        if expected != row["digest"] or sha256_digest(row["payload"]) != expected:
            raise KernelError(artifact_digest_mismatch("frozen delivery target digest differs"))
        target = row["payload"]
        if not isinstance(target.get("sink_id"), str) or not target["sink_id"]:
            raise KernelError(invalid_input("delivery target requires a sink_id"))
        return target

    def _require_delivery_provider(
        self, snapshot: Mapping[str, Any], *, scope_mode: str
    ) -> Mapping[str, Any]:
        """Require the configured provider to accept the approved sink and target."""
        if self.provider is None:
            raise KernelError(capability_unavailable("no delivery provider registered"))
        target = self._delivery_target(snapshot)
        if target["sink_id"] not in self.provider.sink_ids or not self.provider.target_matches(
            target, scope_mode=scope_mode
        ):
            raise KernelError(
                permission_denied("approved target is outside the configured delivery provider")
            )
        return target

    def _delivery_manifest(self, operation_id: str, snapshot: Mapping[str, Any]) -> ArchiveManifest:
        """Build the same manifest for application and subsequent effect reads."""
        target = self._delivery_target(snapshot)
        artifacts = tuple(
            ArtifactRef(
                a["artifact_id"], a["sha256"], a["size_bytes"], a["media_type"], a["required"]
            )
            for a in snapshot["body"].get("artifacts", [])
        )
        return ArchiveManifest(
            manifest_id=operation_id,
            snapshot_digest=snapshot["digest"],
            delivery_operation_refs=(operation_id,),
            artifacts=artifacts,
            required_sinks=(target["sink_id"],),
        )

    def delivery_apply(self, ctx: CommandContext, payload: Mapping[str, Any]) -> CommandReceipt:
        from ..design.references import checked_payload

        self._require(CAP_DELIVERY, ctx)
        data = checked_payload("delivery.apply", payload)
        approval, _ = self._head_payload("approval", data["approval_id"])
        if approval is None:
            raise KernelError(reference_not_found("approval not found"))
        return self.apply_delivery(
            ctx, data["approval_id"], approval["snapshot_id"], data["snapshot_digest"]
        )

    def claim_delivery(
        self,
        ctx: CommandContext,
        approval_id: str,
        snapshot_digest: str,
        *,
        lease_seconds: int = 60,
    ) -> CommandReceipt:
        return self._claim(
            ctx,
            _new_id("operation"),
            approval_id,
            None,
            snapshot_digest,
            lease_seconds=lease_seconds,
        )

    def _claim_in_transaction(
        self, h, ctx, operation_id, approval_id, snapshot_id, snapshot_digest, *, lease_seconds
    ):
        self._require(CAP_DELIVERY, ctx)
        approval, approval_head = self._head_payload("approval", approval_id)
        if approval is None or approval_head is None:
            raise KernelError(reference_not_found("approval not found"))
        if approval.get("status") != ApprovalStatus.APPROVED.value or _expired_at(
            approval.get("expires_at")
        ):
            raise KernelError(
                approval_invalid(f"approval is {approval.get('status')}, not approved")
            )
        if approval.get("snapshot_digest") != snapshot_digest:
            raise KernelError(approval_invalid("snapshot digest mismatch"))
        if approval.get("operation_id"):
            raise KernelError(approval_invalid("approval is already bound to an operation"))
        snap = self._snapshot(approval["snapshot_id"])
        if snap is None:
            raise KernelError(reference_not_found("snapshot not found"))
        if not self._snapshot_eligible(snap):
            raise KernelError(_snapshot_changed("decisive inputs changed; re-request approval"))
        problem = self._evidence_problem(snap["body"])
        if problem is not None:
            raise KernelError(problem)
        self._require_delivery_provider(snap, scope_mode=ctx.scope.mode)
        reserved = {
            "operation_id": operation_id,
            "approval_id": approval_id,
            "snapshot_id": approval["snapshot_id"],
            "digest": snapshot_digest,
            "task_id": (snap["body"].get("task_ref") or {}).get("object_id"),
            "status": DeliveryState.CLAIMED.value,
            "epoch": 1,
            "lease_until": _utc_in(lease_seconds),
            "provider": type(self.provider).__name__,
            "apply_blocked": False,
            "claimed_seq": h.records.commit_seq,
        }
        op_ref = h.records.append_revision("delivery", operation_id, reserved, "delivery.v1")
        h.records.publish_head(op_ref, "current")
        bound = {**approval, "operation_id": operation_id}
        approval_ref = h.records.append_revision("approval", approval_id, bound, "approval.v1")
        h.records.publish_head(
            approval_ref, "current", expected_head_version=str(approval_head["head_version"])
        )
        h.audit(
            "delivery.claimed",
            payload={"operation_id": operation_id, "approval_id": approval_id},
            object_refs=[op_ref.to_dict()],
        )
        h.outcome.object_refs = (op_ref,)

    def _claim(
        self,
        ctx: CommandContext,
        operation_id: str,
        approval_id: str,
        snapshot_id: str | None,
        snapshot_digest: str,
        *,
        lease_seconds: int,
    ) -> CommandReceipt:
        def cb(h):
            self._claim_in_transaction(
                h,
                ctx,
                operation_id,
                approval_id,
                snapshot_id,
                snapshot_digest,
                lease_seconds=lease_seconds,
            )

        return UnitOfWork(self.store, ctx, "delivery.claim").execute(cb)

    def apply_start_delivery(self, ctx: CommandContext, operation_id: str) -> CommandReceipt:
        receipt, _ = self._apply_start(ctx, operation_id)
        return receipt

    def _apply_start(self, ctx: CommandContext, operation_id: str) -> tuple[CommandReceipt, bool]:
        def cb(h):
            self._require(CAP_DELIVERY, ctx)
            payload, head = self._head_payload("delivery", operation_id)
            if payload is None or head is None:
                raise KernelError(reference_not_found("operation not found"))
            if payload.get("apply_blocked"):
                raise KernelError(
                    BlockError(
                        "CANCEL_PENDING",
                        "apply was blocked by a task termination",
                        category="business",
                    )
                )
            if payload.get("status") != DeliveryState.CLAIMED.value:
                raise KernelError(
                    invalid_input(f"operation is {payload.get('status')}, cannot apply-start")
                )
            approval, approval_head = self._head_payload("approval", payload["approval_id"])
            if (
                approval is None
                or approval.get("status") != ApprovalStatus.APPROVED.value
                or _expired_at(approval.get("expires_at"))
                or approval.get("operation_id") != operation_id
            ):
                raise KernelError(approval_invalid("approval is no longer valid at apply-start"))
            if _expired_at(payload.get("lease_until")):
                raise KernelError(approval_invalid("delivery claim expired before apply-start"))
            snap = self._snapshot(payload["snapshot_id"])
            if (
                snap is None
                or snap["digest"] != payload["digest"]
                or not self._snapshot_eligible(snap)
            ):
                raise KernelError(_snapshot_changed("decisive inputs changed before apply-start"))
            problem = self._evidence_problem(snap["body"])
            if problem is not None:
                raise KernelError(problem)
            self._require_delivery_provider(snap, scope_mode=ctx.scope.mode)
            transition = flow.delivery_transition(
                payload["status"], DeliveryState.APPLYING.value, external_fencing=False
            )
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)
            new = {
                **payload,
                "status": transition.to_state,
                "apply_started_at": _utc_now(),
                "apply_started_seq": h.records.commit_seq,
            }
            r = h.records.append_revision("delivery", operation_id, new, "delivery.v1")
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            self._record_delivery_blocker(h, r, new)
            approval, approval_head = self._head_payload("approval", payload["approval_id"])
            if approval is not None and approval_head is not None:
                aref = h.records.append_revision(
                    "approval",
                    payload["approval_id"],
                    {**approval, "apply_started": True},
                    "approval.v1",
                )
                h.records.publish_head(
                    aref, "current", expected_head_version=str(approval_head["head_version"])
                )
            snap = self._snapshot(payload["snapshot_id"])
            if snap is not None:
                self._advance_task(h, ctx, snap["body"].get("task_ref"), "delivery.start")
            h.outcome.object_refs = (r,)
            h.outcome.operation_id = operation_id

        uow = UnitOfWork(self.store, ctx, "delivery.apply")
        receipt = uow.execute(cb)
        return receipt, uow.did_commit

    def apply_delivery(
        self, ctx: CommandContext, approval_id: str, snapshot_id: str, snapshot_digest: str
    ) -> CommandReceipt:
        self._require(CAP_DELIVERY, ctx)
        replay = UnitOfWork(self.store, ctx, "delivery.apply")._check_idempotency()
        if replay is not None:
            # A crash after claim commit can leave the operation claimed while
            # the command receipt is already durable. Resume only that
            # pre-start window with its CAS winner. A provider may additionally
            # permit repeated same-operation apply through an explicit guarantee.
            if replay.status == "accepted" and replay.operation_id:
                operation_id = replay.operation_id
                operation, _ = self._head_payload("delivery", operation_id)
                if operation is not None and operation.get("status") == DeliveryState.CLAIMED.value:
                    snap = self._snapshot(operation.get("snapshot_id", ""))
                    if snap is not None:
                        started, did_start = self._apply_start(
                            self._derive(ctx, f"start:{operation_id}", operation_id), operation_id
                        )
                        if started.status != "rejected" and did_start:
                            self._do_apply(ctx, operation_id, snap)
                        elif started.status == "rejected":
                            return started
                elif (
                    operation is not None
                    and operation.get("status") == DeliveryState.APPLYING.value
                    and not operation.get("apply_blocked")
                    and self._provider_replays_effects()
                ):
                    effect = self._effect_for_reconcile(
                        operation_id, operation, None,
                        external_fence=False, scope_mode=ctx.scope.mode,
                    )
                    if effect.status in {EffectStatus.APPLIED.value, EffectStatus.ABSENT_FINAL.value}:
                        self.delivery_reconcile(
                            self._derive(ctx, f"resume-observe:{operation_id}", operation_id),
                            operation_id,
                        )
                    else:
                        snap = self._snapshot(operation.get("snapshot_id", ""))
                        if snap is not None:
                            self._do_apply(ctx, operation_id, snap)
            return replay
        # An elapsed approval TTL is a durable fact about time, not a decision,
        # so record it here (in its own committed transaction) instead of only
        # on the human-only decide path; otherwise an approval nobody ever
        # judged stays pending forever and the task phase stays blocked. The
        # main claim below then rejects the no-longer-approved approval as
        # usual, but the expiry is now durable and the phase is released.
        approval_now, _ = self._head_payload("approval", approval_id)
        if (
            approval_now is not None
            and approval_now.get("status") == ApprovalStatus.PENDING.value
            and _expired_at(approval_now.get("expires_at"))
        ):
            self._mark_expired(ctx, approval_id)
        self.refresh_approvals(ctx)
        state = {}

        def cb(h):
            payload, _ = self._head_payload("approval", approval_id)
            if payload is None:
                raise KernelError(reference_not_found("approval not found"))
            if payload.get("status") != ApprovalStatus.APPROVED.value:
                raise KernelError(approval_invalid("approval is not approved"))
            snap = self._snapshot(snapshot_id)
            if snap is None or snap["digest"] != snapshot_digest:
                raise KernelError(_snapshot_changed("snapshot digest mismatch"))
            if (
                payload.get("snapshot_id") != snapshot_id
                or payload.get("snapshot_digest") != snapshot_digest
            ):
                raise KernelError(approval_invalid("approval belongs to another snapshot"))
            if not self._snapshot_eligible(snap):
                raise KernelError(_snapshot_changed("decisive inputs changed"))
            if self.provider is None:
                raise KernelError(capability_unavailable("no delivery provider registered"))
            operation_id = (
                "operation-"
                + sha256_digest(
                    {"principal": ctx.scope.principal_id, "apply": ctx.idempotency_key}
                )[:20]
            )
            self._claim_in_transaction(
                h, ctx, operation_id, approval_id, snapshot_id, snapshot_digest, lease_seconds=120
            )
            h.outcome.operation_id = operation_id
            state["snapshot"] = snap

        uow = UnitOfWork(self.store, ctx, "delivery.apply")
        receipt = uow.execute(cb)
        if receipt.status != "accepted" or not uow.did_commit:
            return receipt
        operation_id = receipt.operation_id
        started, did_start = self._apply_start(
            self._derive(ctx, f"start:{operation_id}", operation_id), operation_id
        )
        if started.status == "rejected":
            return started
        if did_start:
            self._do_apply(ctx, operation_id, state["snapshot"])
        return receipt

    def _provider_replays_effects(self) -> bool:
        """Registration proved the effect class; replay is class-gated only.

        The proof lives in ``validate_provider_effect_declaration`` at
        DeliveryService construction: an unreadable or contradictory
        declaration is refused there, so this runtime gate never has to
        guess from raw capability flags.
        """
        return getattr(self, "effect_class", None) == IDEMPOTENT_REPLAY

    def _do_apply(self, ctx: CommandContext, operation_id: str, snap: dict[str, Any]) -> None:
        self._require(CAP_DELIVERY, ctx)
        started, _ = self._head_payload("delivery", operation_id)
        if started is None or started["status"] != DeliveryState.APPLYING.value:
            raise KernelError(invalid_input("delivery has not acquired apply-start"))
        self._require_delivery_provider(snap, scope_mode=ctx.scope.mode)
        started_epoch = started["epoch"]
        manifest = self._delivery_manifest(operation_id, snap)
        sink_id = manifest.required_sinks[0]
        sink_receipt = None
        provider_state = None
        error = None
        try:
            sink_receipt = self.provider.apply(manifest, sink_id, operation_id)
            provider_state = (
                sink_receipt.get("state") if isinstance(sink_receipt, Mapping) else None
            )
            error = sink_receipt.get("error") if isinstance(sink_receipt, Mapping) else None
        except DeliveryPreWriteRefusal as exc:
            error = _error_evidence(exc, "provider.apply")
            provider_state = "pre_write_refusal"
        except KernelError as exc:
            error = _error_evidence(exc, "provider.apply")
            provider_state = "unknown"
        except Exception as exc:
            # A provider exception does not establish whether publication happened.
            error = _error_evidence(exc, "provider.apply")
            provider_state = "unknown"
        manifest_digest = manifest.digest()
        observation_diagnostics: dict[str, dict[str, str]] = {}
        effect = self._query_effect(
            operation_id,
            manifest_id=operation_id,
            expected_digest=manifest_digest,
            provider_state=provider_state,
            scope_mode=ctx.scope.mode,
            observation_diagnostics=observation_diagnostics,
        )
        if error is None:
            error = observation_diagnostics.get("error")
        status = self._transition_delivery_state(started["status"], effect, started)

        settle_ctx = self._derive(
            ctx, f"settle:{operation_id}", {"operation_id": operation_id, "status": status}
        )

        def cb(h):
            payload, head = self._head_payload("delivery", operation_id)
            if payload is None or head is None:
                raise KernelError(reference_not_found("operation not found"))
            if payload.get("epoch") != started_epoch or payload["status"] in _TERMINAL_DELIVERY:
                h.audit(
                    "delivery.late_settlement",
                    {"operation_id": operation_id, "epoch": started_epoch},
                )
                return
            new = {
                **payload,
                "status": status,
                "effect_status": effect.status,
                "observation_status": _observation_status(effect),
                "execution_terminal": effect.execution_terminal,
                "manifest_digest": manifest_digest,
                "sink_receipt": dict(sink_receipt) if isinstance(sink_receipt, Mapping) else None,
                "error": error,
                "settled_seq": h.records.commit_seq,
            }
            if observation_diagnostics:
                new["observation_diagnostics"] = observation_diagnostics
            if effect.fence_evidence_ref is not None:
                new["fence_evidence_ref"] = effect.fence_evidence_ref.to_dict()
            r = h.records.append_revision("delivery", operation_id, new, "delivery.v1")
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            self._after_delivery_settlement(h, ctx, operation_id, r, new, effect)
            h.outcome.object_refs = (r,)

        UnitOfWork(self.store, settle_ctx, "delivery.settle").execute(cb)
