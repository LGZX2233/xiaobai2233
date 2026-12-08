"""Delivery reconciliation and effect observation.

Separated from claim/apply so the external-effect contract is reviewable on its
own: reconcile observes a frozen operation, never replays an external write, and
keeps stale-epoch or terminal results as audit facts.
"""

from __future__ import annotations

from typing import Any, Mapping

from ...contracts import DeliveryState, EffectStatus, sha256_digest
from ...contracts.dto import CommandContext, CommandReceipt, EffectReceipt, ObjectRef
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    invalid_input,
    permission_denied,
    reference_not_found,
)
from ...data.store.uow import UnitOfWork
from ...domain import delivery as delivery_rules
from ...domain import flow
from ...internal.delivery_provider_ports import ObservedObjectEffectReceipt
from ...mode_policy import ModePolicy
from .common import _TERMINAL_DELIVERY, CAP_DELIVERY, _expired_at
from .operations import _error_evidence, _observation_status


class ReconciliationMixin:
    """Reconcile operations and normalise provider effect observations."""

    def attest_absence(
        self,
        ctx: CommandContext,
        operation_id: str,
        *,
        reason: str,
        is_human: bool,
    ) -> CommandReceipt:
        """Store a trusted human's absence-only fence for an uncertain delivery."""
        self._require(CAP_DELIVERY, ctx)
        self._require_human(is_human)
        if not isinstance(reason, str) or not reason.strip():
            raise KernelError(invalid_input("absence attestation requires a reason"))
        uow = UnitOfWork(self.store, ctx, "delivery.attest_absent")
        replay = uow._check_idempotency()
        if replay is not None:
            return replay
        current, _ = self._head_payload("delivery", operation_id)
        observed = EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
        observation_diagnostics: dict[str, dict[str, str]] = {}
        if current is not None and current.get("status") in {
            DeliveryState.APPLYING.value,
            DeliveryState.UNKNOWN.value,
        }:
            # Observe outside the write transaction. A later publication is
            # checked again by reconcile before it may consume this fence.
            observed = self._query_effect(
                operation_id,
                manifest_id=operation_id,
                expected_digest=self._expected_manifest_digest(current),
                provider_state=None,
                scope_mode=ctx.scope.mode,
                observation_diagnostics=observation_diagnostics,
            )
        fence_id = "fence-" + sha256_digest(
            {"operation_id": operation_id, "idempotency_key": ctx.idempotency_key}
        )[:20]

        def cb(h):
            current, head = self._head_payload("delivery", operation_id)
            if current is None or head is None:
                raise KernelError(reference_not_found("operation not found"))
            if current.get("status") in _TERMINAL_DELIVERY:
                raise KernelError(
                    invalid_input("absence attestation is only valid for an unsettled operation")
                )
            if current.get("status") not in {
                DeliveryState.APPLYING.value,
                DeliveryState.UNKNOWN.value,
            }:
                raise KernelError(
                    invalid_input("absence attestation requires applying or unknown delivery")
                )
            if observed.status == EffectStatus.APPLIED.value:
                raise KernelError(
                    invalid_input(
                        "provider verified delivery already applied; reconcile instead of attesting absence"
                    )
                )
            existing = self.store.get_head("fence", fence_id, "current")
            if existing is not None:
                h.outcome.object_refs = (
                    ObjectRef(self.store.project_id, "fence", fence_id, existing["revision_id"]),
                )
                h.outcome.operation_id = operation_id
                return
            snapshot = self._snapshot(current.get("snapshot_id", ""))
            target_ref = None
            if snapshot is not None:
                target_ref = snapshot.get("body", {}).get("delivery", {}).get("target_ref")
            payload = {
                "schema_version": "1.0.0",
                "fence_id": fence_id,
                "operation_id": operation_id,
                "delivery_revision_id": head["revision_id"],
                "snapshot_id": current.get("snapshot_id"),
                "snapshot_digest": current.get("digest"),
                "target_ref": target_ref,
                "assertion": "absent",
                "status": EffectStatus.ABSENT_FINAL.value,
                "observation_status": _observation_status(observed),
                "observation_diagnostics": dict(observation_diagnostics),
                "reason": reason.strip(),
                "asserted_by": ctx.scope.principal_id,
                "asserted_seq": h.records.commit_seq,
            }
            ref = h.records.append_revision("fence", fence_id, payload, "fence.v1")
            h.records.publish_head(ref, "current")
            h.audit(
                "delivery.absence_attested",
                payload={"operation_id": operation_id, "fence_id": fence_id},
                object_refs=[ref.to_dict()],
            )
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = operation_id

        return uow.execute(cb)

    def delivery_reconcile(
        self,
        ctx: CommandContext,
        operation_id: str,
        *,
        effect_receipt: Any | None = None,
        epoch: int | None = None,
        external_fence: bool = False,
    ) -> CommandReceipt:
        self._require(CAP_DELIVERY, ctx)
        if effect_receipt is not None and not ModePolicy.allows_effect_receipt_reconcile(
            ctx.scope.mode
        ):
            raise KernelError(
                permission_denied(
                    "supplied effect receipts are only available to explicit test scopes; configure a delivery provider"
                )
            )
        payload, _ = self._head_payload("delivery", operation_id)
        if payload is None:
            raise KernelError(reference_not_found("operation not found"))
        if payload.get("status") in _TERMINAL_DELIVERY or (
            epoch is not None and epoch != int(payload.get("epoch", 1))
        ):
            return self._noop(ctx, operation_id, epoch=epoch)

        observed_epoch = int(payload.get("epoch", 1))
        observation_diagnostics: dict[str, dict[str, str]] = {}
        effect = self._effect_for_reconcile(
            operation_id,
            payload,
            effect_receipt,
            external_fence=external_fence,
            scope_mode=ctx.scope.mode,
            observation_diagnostics=observation_diagnostics,
        )
        if (
            effect.status == EffectStatus.ABSENT_FINAL.value
            and not delivery_rules.reconcile_requires_terminal_evidence(
                effect.status,
                execution_terminal=effect.execution_terminal,
                fence_evidence_ref=effect.fence_evidence_ref,
            )
        ):
            # "the target is missing right now" is not proof of no effect
            effect = EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)

        def cb(h):
            self._require(CAP_DELIVERY, ctx)
            current, cur_head = self._head_payload("delivery", operation_id)
            if current is None or cur_head is None:
                raise KernelError(reference_not_found("operation not found"))
            if observed_epoch != int(current.get("epoch", 1)):
                # a late result from an old epoch is audited, never applied
                self._audit_stale_epoch(h, operation_id, current, cur_head, observed_epoch)
                return
            state = current.get("status")
            if state in _TERMINAL_DELIVERY:
                h.audit("delivery.terminal_result_preserved", {"operation_id": operation_id})
                return
            new_state = self._reconciled_state(state, effect, current)
            if new_state == state:
                h.audit(
                    "delivery.reconcile_no_change",
                    payload={
                        "operation_id": operation_id,
                        "state": state,
                        "effect": effect.status,
                        **observation_diagnostics,
                    },
                )
                return
            new = {
                **current,
                "status": new_state,
                "effect_status": effect.status,
                "observation_status": _observation_status(effect),
                "execution_terminal": effect.execution_terminal,
                "reconciled": True,
                "reconciled_seq": h.records.commit_seq,
            }
            if observation_diagnostics:
                new["observation_diagnostics"] = observation_diagnostics
                if "error" in observation_diagnostics and new.get("error") is None:
                    new["error"] = observation_diagnostics["error"]
            if effect.verified_digest is not None:
                new["manifest_digest"] = effect.verified_digest
            if effect.fence_evidence_ref is not None:
                new["fence_evidence_ref"] = effect.fence_evidence_ref.to_dict()
            r = h.records.append_revision("delivery", operation_id, new, "delivery.v1")
            h.records.publish_head(
                r, "current", expected_head_version=str(cur_head["head_version"])
            )
            if effect.status == EffectStatus.APPLIED.value:
                fence_ref = self._stored_fence(operation_id)
                if fence_ref is not None:
                    h.audit(
                        "delivery.absence_fence_contradicted",
                        payload={
                            "operation_id": operation_id,
                            "fence_evidence_ref": fence_ref.to_dict(),
                            "verified_digest": effect.verified_digest,
                        },
                        object_refs=[r.to_dict(), fence_ref.to_dict()],
                    )
            self._after_delivery_settlement(h, ctx, operation_id, r, new, effect)
            if (
                state == DeliveryState.CLAIMED.value
                and new_state == DeliveryState.PREPARED.value
            ):
                # An unstarted lease expiry releases only the approval binding;
                # the approved snapshot can be claimed again without a second
                # approval, while the old operation remains an audit fact.
                self._release_approval_latches(
                    h, operation_id, clear_operation_id=True, clear_apply_started=False
                )
            h.audit(
                "delivery.reconciled",
                payload={
                    "operation_id": operation_id,
                    "from": state,
                    "to": new_state,
                    "effect": effect.status,
                    **observation_diagnostics,
                },
                object_refs=[r.to_dict()],
            )
            h.outcome.object_refs = (r,)

        return UnitOfWork(self.store, ctx, "delivery.reconcile").execute(cb)

    def _release_approval_latches(
        self,
        h,
        operation_id: str,
        *,
        clear_operation_id: bool,
        clear_apply_started: bool,
    ) -> None:
        operation, _ = self._head_payload("delivery", operation_id)
        if operation is None:
            return
        approval_id = operation.get("approval_id")
        if not isinstance(approval_id, str):
            return
        approval, approval_head = self._head_payload("approval", approval_id)
        if approval is None or approval_head is None:
            return
        if approval.get("operation_id") != operation_id:
            return
        updates: dict[str, Any] = {}
        if clear_operation_id:
            updates["operation_id"] = None
        if clear_apply_started and approval.get("apply_started"):
            updates["apply_started"] = False
        if not updates:
            return
        ref = h.records.append_revision(
            "approval", approval_id, {**approval, **updates}, "approval.v1"
        )
        h.records.publish_head(
            ref, "current", expected_head_version=str(approval_head["head_version"])
        )
        h.audit(
            "approval.delivery_latches_released",
            payload={
                "approval_id": approval_id,
                "operation_id": operation_id,
                "cleared": sorted(updates),
            },
            object_refs=[ref.to_dict()],
        )

    def _transition_delivery_state(
        self, state: str, effect: EffectReceipt, current: Mapping[str, Any]
    ) -> str:
        """Apply the shared delivery transition table to an observed effect."""
        target = delivery_rules.delivery_state_for_effect(effect.status)
        if state == DeliveryState.PREPARED.value:
            return state
        if state == DeliveryState.CLAIMED.value and target == DeliveryState.UNKNOWN.value:
            if not _expired_at(current.get("lease_until")):
                return state
            event = "lease_expired"
        elif target == state:
            return state
        else:
            event = (
                "timeout"
                if state == DeliveryState.APPLYING.value
                and target == DeliveryState.UNKNOWN.value
                else target
            )
        transition = flow.delivery_transition(
            state,
            event,
            external_fencing=effect.fence_evidence_ref is not None,
        )
        if isinstance(transition, flow.Rejection):
            raise KernelError(transition.error)
        return transition.to_state

    def _after_delivery_settlement(
        self,
        h,
        ctx: CommandContext,
        operation_id: str,
        operation_ref: ObjectRef,
        payload: Mapping[str, Any],
        effect: EffectReceipt,
    ) -> None:
        """Resolve blockers and release approval/task latches together."""
        self._record_delivery_blocker(h, operation_ref, payload)
        if (
            payload.get("status") == DeliveryState.FAILED.value
            and effect.status == EffectStatus.ABSENT_FINAL.value
        ):
            # Keep this approval bound to the failed attempt so it cannot be
            # claimed again. Clearing the started latch lets a human revoke it;
            # a new request must then receive a new approval.
            self._release_approval_latches(
                h, operation_id, clear_operation_id=False, clear_apply_started=True
            )

    def _record_delivery_blocker(
        self, h, operation_ref: ObjectRef, payload: Mapping[str, Any]
    ) -> None:
        blocker_id = (
            "delivery-blocker-" + sha256_digest({"operation_id": operation_ref.object_id})[:40]
        )
        head = self.store.get_head("blocker", blocker_id, "current")
        if payload["status"] in _TERMINAL_DELIVERY:
            if head is not None:
                ref = ObjectRef(self.store.project_id, "blocker", blocker_id, head["revision_id"])
                body = self.store.get_revision(ref)["payload"]
                if body["status"] == "open":
                    resolved = h.blockers.resolve(
                        ref, operation_ref, expected_head_version=str(head["head_version"])
                    )
                    h.audit(
                        "blocker.resolved",
                        object_refs=[resolved.to_dict(), operation_ref.to_dict()],
                    )
            return
        if payload["status"] not in {"applying", "unknown"} or head is not None:
            return
        snapshot = self._snapshot(payload["snapshot_id"])
        task_ref = ObjectRef.from_dict(snapshot["body"]["task_ref"])
        ref = h.blockers.open(blocker_id, task_ref, "DELIVERY_OUTCOME_PENDING", operation_ref)
        h.audit("blocker.opened", object_refs=[ref.to_dict(), operation_ref.to_dict()])

    def _audit_stale_epoch(
        self, h, operation_id: str, current: Mapping[str, Any], head: Mapping[str, Any], epoch: int
    ) -> None:
        ref = ObjectRef(self.store.project_id, "delivery", operation_id, head["revision_id"])
        h.audit(
            "delivery.stale_epoch_result",
            payload={
                "operation_id": operation_id,
                "result_epoch": epoch,
                "current_epoch": current.get("epoch"),
            },
            object_refs=[ref.to_dict()],
        )

    def _noop(
        self,
        ctx: CommandContext,
        operation_id: str,
        *,
        epoch: int | None,
    ) -> CommandReceipt:
        def cb(h):
            payload, head = self._head_payload("delivery", operation_id)
            if payload is None or head is None:
                raise KernelError(reference_not_found("operation not found"))
            if epoch is not None and epoch != int(payload.get("epoch", 1)):
                self._audit_stale_epoch(h, operation_id, payload, head, epoch)
                return
            ref = ObjectRef(self.store.project_id, "delivery", operation_id, head["revision_id"])
            h.audit(
                "delivery.reconcile_noop",
                payload={"operation_id": operation_id, "status": payload.get("status")},
                object_refs=[ref.to_dict()],
            )

        return UnitOfWork(self.store, ctx, "delivery.reconcile").execute(cb)

    def _reconciled_state(
        self, state: str, effect: EffectReceipt, current: Mapping[str, Any]
    ) -> str:
        return self._transition_delivery_state(state, effect, current)

    def _effect_for_reconcile(
        self,
        operation_id: str,
        payload: Mapping[str, Any],
        effect_receipt: Any | None,
        *,
        external_fence: bool,
        scope_mode: str,
        observation_diagnostics: dict[str, dict[str, str]] | None = None,
    ) -> EffectReceipt:
        """Prefer verified provider effects over human-attested absence.

        An unavailable observation stays unknown unless a stored absence fence
        supplies the missing evidence. Test-only supplied receipts are explicit.
        """
        if effect_receipt is not None:
            return self._normalise_effect(
                operation_id,
                effect_receipt,
                external_fence=external_fence,
                expected_digest=self._expected_manifest_digest(payload),
            )
        observed = self._query_effect(
            operation_id,
            manifest_id=operation_id,
            expected_digest=self._expected_manifest_digest(payload),
            provider_state=None,
            scope_mode=scope_mode,
            observation_diagnostics=observation_diagnostics,
        )
        if observed.status == EffectStatus.APPLIED.value:
            return observed
        fence_ref = self._stored_fence(operation_id)
        if fence_ref is not None:
            # A human assertion cannot override an effect verified by digest.
            self._validate_fence(fence_ref, operation_id)
            return EffectReceipt(
                operation_id,
                EffectStatus.ABSENT_FINAL.value,
                execution_terminal=True,
                fence_evidence_ref=fence_ref,
            )
        return observed

    def _expected_manifest_digest(self, payload: Mapping[str, Any]) -> str | None:
        """The digest the delivery should have produced, from the frozen snapshot."""
        snap = self._snapshot(payload.get("snapshot_id", ""))
        if snap is None:
            return None
        digest = self._delivery_manifest(payload["operation_id"], snap).digest()
        if payload.get("manifest_digest") not in (None, digest):
            raise KernelError(
                artifact_digest_mismatch(
                    "delivery manifest digest differs from the frozen snapshot"
                )
            )
        return digest

    def _query_effect(
        self,
        operation_id: str,
        *,
        manifest_id: str,
        expected_digest: str | None,
        provider_state: str | None,
        scope_mode: str,
        observation_diagnostics: dict[str, dict[str, str]] | None = None,
    ) -> EffectReceipt:
        """Read validated evidence; unavailable or invalid observations stay unknown."""
        payload, _ = self._head_payload("delivery", operation_id)
        snapshot = self._snapshot(payload["snapshot_id"]) if payload else None
        manifest = self._delivery_manifest(operation_id, snapshot) if snapshot is not None else None
        if self.provider is None:
            return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
        try:
            if snapshot is not None:
                self._require_delivery_provider(snapshot, scope_mode=scope_mode)
            observed = self.provider.observe(
                operation_id,
                manifest_id,
                expected_digest,
                provider_state=provider_state,
                manifest=manifest,
            )
            effect = self._normalise_effect(
                operation_id, observed, external_fence=False, expected_digest=expected_digest
            )
            if observation_diagnostics is not None and isinstance(
                effect, ObservedObjectEffectReceipt
            ):
                observation_diagnostics["object"] = {
                    "object_id": effect.object_id,
                    "observed_at": effect.observed_at,
                }
            return effect
        except Exception as exc:
            if observation_diagnostics is not None:
                # structured evidence: type + truncated message + stage, so an
                # observation failure is never confused with a confirmed absence
                observation_diagnostics["error"] = _error_evidence(exc, "observe")
            return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)

    def _normalise_effect(
        self,
        operation_id: str,
        receipt: Any,
        *,
        external_fence: bool,
        expected_digest: str | None = None,
    ) -> EffectReceipt:
        if receipt is None:
            return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
        if isinstance(receipt, Mapping):
            if receipt.get("operation_id") != operation_id:
                raise KernelError(
                    invalid_input("effect receipt operation_id differs or is missing")
                )
            try:
                fence_ref = (
                    ObjectRef.from_dict(receipt["fence_evidence_ref"])
                    if receipt.get("fence_evidence_ref")
                    else None
                )
            except (KeyError, TypeError, ValueError) as exc:
                raise KernelError(
                    invalid_input("fence evidence must be an exact object reference")
                ) from exc
            if fence_ref is not None:
                self._validate_fence(fence_ref, operation_id)
            status = receipt.get("status", EffectStatus.UNKNOWN.value)
            if status not in {item.value for item in EffectStatus}:
                raise KernelError(invalid_input("effect receipt has an invalid status"))
            if "execution_terminal" in receipt and type(receipt["execution_terminal"]) is not bool:
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            if status == EffectStatus.APPLIED.value and (
                expected_digest is None or receipt.get("verified_digest") != expected_digest
            ):
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            if (
                status == EffectStatus.ABSENT_FINAL.value
                and receipt.get("execution_terminal") is not True
                and fence_ref is None
            ):
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            return EffectReceipt(
                operation_id,
                receipt.get("status", EffectStatus.UNKNOWN.value),
                execution_terminal=receipt.get("execution_terminal") is True,
                fence_evidence_ref=fence_ref,
                verified_digest=receipt.get("verified_digest"),
            )
        if isinstance(receipt, EffectReceipt):
            if receipt.operation_id != operation_id:
                raise KernelError(invalid_input("effect receipt operation_id differs"))
            if receipt.status not in {item.value for item in EffectStatus}:
                raise KernelError(invalid_input("effect receipt has an invalid status"))
            if receipt.fence_evidence_ref is not None:
                self._validate_fence(receipt.fence_evidence_ref, operation_id)
            if receipt.status == EffectStatus.APPLIED.value and (
                expected_digest is None or receipt.verified_digest != expected_digest
            ):
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            if type(receipt.execution_terminal) is not bool:
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            if (
                receipt.status == EffectStatus.ABSENT_FINAL.value
                and not receipt.execution_terminal
                and receipt.fence_evidence_ref is None
            ):
                return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
            return receipt
        return EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)

    def _stored_fence(self, operation_id: str) -> ObjectRef | None:
        for fence_id in self.store.current_head_ids("fence"):
            payload, head = self._head_payload("fence", fence_id)
            if (
                payload is not None
                and head is not None
                and payload.get("operation_id") == operation_id
                and payload.get("assertion", "absent") == "absent"
                and payload.get("status", EffectStatus.ABSENT_FINAL.value)
                == EffectStatus.ABSENT_FINAL.value
            ):
                return ObjectRef(self.store.project_id, "fence", fence_id, head["revision_id"])
        return None

    def _validate_fence(self, fence_ref: ObjectRef, operation_id: str) -> None:
        row = self._exact_revision(fence_ref.to_dict(), kind="fence")
        payload = row["payload"]
        if payload.get("operation_id") != operation_id:
            raise KernelError(invalid_input("fence evidence belongs to a different operation"))
        if payload.get("assertion", "absent") != "absent":
            raise KernelError(invalid_input("fence evidence may assert absence only"))
        if payload.get("status", EffectStatus.ABSENT_FINAL.value) != EffectStatus.ABSENT_FINAL.value:
            raise KernelError(invalid_input("fence evidence has an invalid effect status"))
