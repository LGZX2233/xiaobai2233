"""Snapshot freezing and approval-request commands (P04).

Owns snapshot body validation, decisive-basis eligibility, pinned-reference
resolution and the ``delivery.request`` / ``freeze_snapshot`` /
``request_approval`` entry points. Nothing here talks to a delivery provider.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from ...contracts import (
    ApprovalStatus,
    ValidationError,
    sha256_digest,
    validate_delivery_snapshot_body,
)
from ...contracts.dto import ArtifactRef, CommandContext, CommandReceipt, ObjectRef
from ...contracts.errors import (
    BlockError,
    KernelError,
    artifact_digest_mismatch,
    capability_unavailable,
    evidence_stale,
    invalid_input,
    reference_not_found,
    required_fact_unknown,
    scope_mismatch,
    verification_failed,
)
from ...data.store.uow import UnitOfWork
from ...domain import delivery as delivery_rules
from ...mode_policy import ModePolicy
from ..attempt.integration_inputs import assert_integration_inputs_current
from ..output_records import validate_candidate_outputs
from .common import CAP_DISPATCH, _snapshot_changed


class SnapshotMixin:
    """Freeze/request commands and the evidence gates they enforce."""

    @staticmethod
    def _required_artifact_refs(body: Mapping[str, Any]) -> tuple[ArtifactRef, ...]:
        return tuple(
            ArtifactRef(
                a["artifact_id"], a["sha256"], a["size_bytes"], a["media_type"], a["required"]
            )
            for a in body.get("artifacts", ())
            if a.get("required")
        )

    def _basis(self, body: Mapping[str, Any]) -> dict[str, str]:
        """Content digest of every decisive input referenced by the snapshot.

        Unrelated display-name/audit edits keep the same digest, so they never
        invalidate an approval; a real content change does.
        """
        basis: dict[str, str] = {}
        for ref in delivery_rules.iter_refs(body):
            payload, _ = self._head_payload(ref["object_type"], ref["object_id"])
            projection = (
                delivery_rules.decisive_projection(ref["object_type"], payload)
                if payload is not None
                else "<absent>"
            )
            basis[delivery_rules.ref_key(ref)] = sha256_digest(projection)
        for raw in body.get("verification_refs", ()):
            report = self._verification_state(ObjectRef.from_dict(raw))
            candidate_ref = (report or {}).get("candidate_manifest_ref")
            if candidate_ref:
                candidate, _ = self._head_payload(
                    candidate_ref["object_type"], candidate_ref["object_id"]
                )
                basis[delivery_rules.ref_key(candidate_ref)] = sha256_digest(
                    delivery_rules.decisive_projection("candidate_manifest", candidate)
                )
        return basis

    def _snapshot_eligible(self, snap: Mapping[str, Any]) -> bool:
        body = snap["body"]
        if self._basis(body) != snap.get("eligibility_basis"):
            return False
        attempt_ref = body.get("selected_attempt_ref")
        if attempt_ref is None:
            # Legacy approval-only records have no integration attempt to revalidate.
            return True
        try:
            attempt = self._exact_revision(attempt_ref, kind="attempt")["payload"]
            assert_integration_inputs_current(self.store, attempt)
        except KernelError:
            return False
        return True

    def _execution_mode_problem(self, body: Mapping[str, Any]) -> BlockError | None:
        if not ModePolicy.is_production(body["evidence_mode"]):
            return None
        attempt = self._exact_revision(body["selected_attempt_ref"], kind="attempt")["payload"]
        packet = self._exact_revision(body["packet_ref"], kind="execution_packet")["payload"]
        if not ModePolicy.is_production(attempt.get("mode")) or not ModePolicy.is_production(
            packet.get("mode")
        ):
            return verification_failed(
                "production delivery requires a production attempt and execution packet"
            )
        return None

    def _evidence_problem(self, body: Mapping[str, Any]) -> BlockError | None:
        """A snapshot may only be requested/applied while its evidence is a
        current, passed verification bound to the same candidate."""
        mode_problem = self._execution_mode_problem(body)
        if mode_problem is not None:
            return mode_problem
        attempt_ref = body["selected_attempt_ref"]
        try:
            attempt = self._exact_revision(attempt_ref, kind="attempt")["payload"]
            assert_integration_inputs_current(self.store, attempt)
            validate_candidate_outputs(self.store, attempt, body)
        except KernelError as exc:
            return exc.error
        if self.artifact_storage is None:
            return capability_unavailable("artifact storage must be configured for delivery")
        for artifact in self._required_artifact_refs(body):
            try:
                self.artifact_storage.require_ready((artifact,))
            except KernelError as exc:
                return exc.error
        for ref_dict in body.get("verification_refs", ()):
            ref = ObjectRef.from_dict(ref_dict)
            state = self._verification_state(ref)
            if state is None:
                return evidence_stale(f"verification {ref.object_id} not found")
            if not state.get("passed"):
                return verification_failed(
                    f"verification {ref.object_id} is {state.get('result')}, not passed"
                )
            if state.get("validity") != "current":
                return evidence_stale(f"verification {ref.object_id} is {state.get('validity')}")
            if (
                state.get("attempt_ref") != attempt_ref
                or state.get("candidate_digest") != body.get("candidate_digest")
            ):
                return evidence_stale(f"verification {ref.object_id} belongs to another candidate")
            try:
                candidate = self._exact_revision(state["candidate_manifest_ref"], kind="candidate_manifest")
                self._validate_candidate_attempt(attempt_ref, attempt, candidate["payload"])
            except KernelError as exc:
                return exc.error
            except (KeyError, TypeError, ValueError):
                return evidence_stale(f"verification {ref.object_id} has no exact candidate reference")
        return None

    def _validate_snapshot_references(self, body: Mapping[str, Any]) -> dict[str, str]:
        """Resolve pinned evidence and its relationships before any snapshot commit."""
        digests: dict[str, str] = {}
        for raw in delivery_rules.iter_refs(body):
            row = self._exact_revision(raw)
            key = ":".join(
                raw[name] for name in ("project_id", "object_type", "object_id", "revision_id")
            )
            digests[key] = row["digest"]
            current, _ = self._head_payload(raw["object_type"], raw["object_id"])
            if raw["object_type"] != "task" and current is not None:
                if delivery_rules.decisive_projection(
                    raw["object_type"], current
                ) != delivery_rules.decisive_projection(raw["object_type"], row["payload"]):
                    raise KernelError(
                        evidence_stale("pinned decisive revision is no longer current")
                    )
        self._exact_revision(body["task_ref"], kind="task")
        attempt = self._exact_revision(body["selected_attempt_ref"], kind="attempt")["payload"]
        packet = self._exact_revision(body["packet_ref"], kind="execution_packet")["payload"]
        mode_problem = self._execution_mode_problem(body)
        if mode_problem is not None:
            raise KernelError(mode_problem)
        if (
            not self._same_object(attempt.get("task_ref"), body["task_ref"])
            or not self._same_object(packet.get("task_ref"), body["task_ref"])
            or attempt.get("packet_ref") != body["packet_ref"]
        ):
            raise KernelError(invalid_input("snapshot task, attempt and packet are unrelated"))
        for name in ("requirement_refs", "acceptance_refs", "rule_refs", "design_refs"):
            if name in packet and packet[name] != body[name]:
                raise KernelError(
                    invalid_input(f"snapshot {name} differs from its execution packet")
                )
        for name in ("scope_ref", "input_manifest_ref", "context_manifest_ref", "environment_ref"):
            if name in packet and packet[name] != body[name]:
                raise KernelError(
                    invalid_input(f"snapshot {name} differs from its execution packet")
                )
        if not body.get("verification_refs"):
            raise KernelError(required_fact_unknown("snapshot needs verified evidence"))
        for raw in body["verification_refs"]:
            report = self._exact_revision(raw, kind="verification")["payload"]
            if (
                report.get("attempt_ref") != body["selected_attempt_ref"]
                or report.get("candidate_digest") != body["candidate_digest"]
                or report.get("evidence_mode") != body["evidence_mode"]
            ):
                raise KernelError(
                    evidence_stale("verification does not bind this snapshot candidate")
                )
            candidate = self._exact_revision(
                report["candidate_manifest_ref"], kind="candidate_manifest"
            )["payload"]
            if candidate.get("candidate_digest") != body["candidate_digest"]:
                raise KernelError(
                    artifact_digest_mismatch("candidate digest differs from snapshot")
                )
            if sorted(candidate.get("artifacts", []), key=lambda a: a["artifact_id"]) != sorted(
                body["artifacts"], key=lambda a: a["artifact_id"]
            ):
                raise KernelError(
                    artifact_digest_mismatch("snapshot artifacts differ from candidate")
                )
            if report.get("acceptance_refs") != body["acceptance_refs"]:
                raise KernelError(evidence_stale("verification acceptance differs from snapshot"))
        problem = self._evidence_problem(body)
        if problem is not None:
            raise KernelError(problem)
        selections = self.store.current_head_ids("selection")
        if not any(
            (selection := self._head_payload("selection", row)[0])
            and selection.get("purpose") == "delivery"
            and selection.get("status", "current") == "current"
            and selection.get("attempt_ref") == body["selected_attempt_ref"]
            and all(
                ref in selection.get("verification_refs", []) for ref in body["verification_refs"]
            )
            for row in selections
        ):
            raise KernelError(required_fact_unknown("snapshot has no matching delivery selection"))
        return digests

    @staticmethod
    def _delivery_natural_key(body: Mapping[str, Any]) -> tuple:
        """Content-independent identity of a delivery request (walkthrough D4).

        ``delivery.request`` derives the snapshot id (and the head-less
        scope/input/context manifests) from the idempotency key, so two keys for
        the same delivery intent freeze different digests and the digest-only
        dedup in ``_request_approval`` cannot recognise them. The natural key
        below is stable across idempotency keys: same task, same pinned attempt,
        same candidate content and same target is one approval chain.
        """
        delivery = body.get("delivery") or {}
        return (
            body.get("task_ref"),
            body.get("selected_attempt_ref"),
            body.get("candidate_digest"),
            delivery.get("target_ref"),
        )

    def _reusable_delivery_approval(
        self, natural_key: tuple
    ) -> tuple[ObjectRef, dict[str, Any]] | None:
        """Find a live (pending/approved, still eligible) approval chain whose
        frozen snapshot matches the delivery natural key."""
        for other in self._approval_heads():
            payload, _ = self._head_payload("approval", other)
            if payload is None or payload.get("status") not in (
                ApprovalStatus.PENDING.value,
                ApprovalStatus.APPROVED.value,
            ):
                continue
            snap = self._snapshot(payload.get("snapshot_id", ""))
            if snap is None or not self._snapshot_eligible(snap):
                continue
            if self._delivery_natural_key(snap["body"]) == natural_key:
                head = self.store.get_head("approval", other, "current")
                return (
                    ObjectRef(self.store.project_id, "approval", other, head["revision_id"]),
                    snap,
                )
        return None

    def delivery_request(self, ctx: CommandContext, payload: Mapping[str, Any]) -> CommandReceipt:
        from ..design.references import checked_payload, current, exact

        def cb(h):
            self._require(CAP_DISPATCH, ctx)
            data = checked_payload("delivery.request", payload)
            selection_ref, selection_row = current(self.store, data["selection_ref"], "selection")
            selection = selection_row["payload"]
            if selection.get("purpose") != "delivery":
                raise KernelError(invalid_input("selection is not for delivery"))
            if selection.get("status", "current") != "current":
                raise KernelError(evidence_stale("delivery selection has been superseded"))
            attempt_ref, attempt_row = exact(self.store, selection["attempt_ref"], "attempt")
            attempt = attempt_row["payload"]
            _, packet_row = exact(self.store, attempt["packet_ref"], "execution_packet")
            packet = packet_row["payload"]
            candidate_ref, candidate_row = current(
                self.store, data["candidate_ref"], "candidate_manifest"
            )
            candidate = candidate_row["payload"]
            self._validate_candidate_attempt(attempt_ref.to_dict(), attempt, candidate)
            _, target_row = current(self.store, data["target_ref"], "delivery_target")
            if target_row["payload"].get("method") != "bundle":
                raise KernelError(capability_unavailable("only bundle delivery is configured"))
            existing = self._reusable_delivery_approval(
                (
                    packet["task_ref"],
                    attempt_ref.to_dict(),
                    candidate["candidate_digest"],
                    data["target_ref"],
                )
            )
            if existing is not None:
                # Same delivery intent: return the live approval chain instead of
                # forking a parallel one. Reuse (not reject) keeps the replay
                # shape of delivery.request -- callers already treat the returned
                # object_refs as "here is your approval" -- and preserves the
                # single-writer property of the approval chain.
                approval_ref, existing_snap = existing
                snap_head = self.store.get_head(
                    "delivery_snapshot", existing_snap["snapshot_id"], "current"
                )
                h.outcome.object_refs = (
                    approval_ref,
                    ObjectRef(
                        self.store.project_id,
                        "delivery_snapshot",
                        existing_snap["snapshot_id"],
                        snap_head["revision_id"],
                    ),
                )
                h.audit(
                    "delivery.request_reused_existing_approval",
                    payload={
                        "approval_id": approval_ref.object_id,
                        "snapshot_id": existing_snap["snapshot_id"],
                    },
                    object_refs=[approval_ref.to_dict()],
                )
                return
            refs = []
            for raw in selection["verification_refs"]:
                _, report = exact(self.store, raw, "verification")
                if report["payload"].get("candidate_manifest_ref") == candidate_ref.to_dict():
                    refs.append(raw)
            if not refs:
                raise KernelError(
                    verification_failed("selected verification does not bind this candidate")
                )
            oid = (
                "request-"
                + sha256_digest({"principal": ctx.scope.principal_id, "key": ctx.idempotency_key})[
                    :20
                ]
            )
            scope_ref = h.records.append_revision("scope", oid, packet["scope"], "scope.v1")
            input_ref = h.records.append_revision(
                "input_manifest",
                oid,
                {
                    "base_content_digest": packet["base_content_digest"],
                    "dependency_refs": packet["dependency_refs"],
                },
                "input_manifest.v1",
            )
            context_ref = h.records.append_revision(
                "context_manifest",
                oid,
                {
                    "requirement_refs": packet["requirement_refs"],
                    "design_ref": packet["design_ref"],
                    "budget_ref": packet["budget_ref"],
                },
                "context_manifest.v1",
            )
            body = {
                "schema_version": "1.0.0",
                "canonicalization": "rfc8785",
                "project_id": self.store.project_id,
                "evidence_mode": ctx.scope.mode,
                "task_ref": packet["task_ref"],
                "selected_attempt_ref": attempt_ref.to_dict(),
                "packet_ref": attempt["packet_ref"],
                "requirement_refs": packet["requirement_refs"],
                "design_refs": [packet["design_ref"]],
                "acceptance_refs": packet["acceptance_refs"],
                "rule_refs": packet["rule_refs"],
                "scope_ref": scope_ref.to_dict(),
                "input_manifest_ref": input_ref.to_dict(),
                "context_manifest_ref": context_ref.to_dict(),
                "environment_ref": packet["environment_ref"],
                "verification_refs": refs,
                "candidate_digest": candidate["candidate_digest"],
                "delivery": {"method": "bundle", "target_ref": data["target_ref"]},
                "artifacts": candidate["artifacts"],
            }
            self._freeze_snapshot(h, ctx, oid, body)
            frozen = h.outcome.object_refs[0]
            self._request_approval(
                h,
                ctx,
                "approval-" + oid,
                oid,
                sha256_digest(body),
                expires_at=self._default_approval_expiry(),
            )
            h.outcome.object_refs = (*h.outcome.object_refs, frozen)

        return UnitOfWork(self.store, ctx, "delivery.request").execute(cb)

    def _default_approval_expiry(self) -> str | None:
        """ISO expiry derived from the composition-level TTL, or None."""
        ttl = getattr(self, "approval_ttl_seconds", None)
        if ttl is None:
            return None
        expiry = datetime.now(timezone.utc) + timedelta(seconds=int(ttl))
        return expiry.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    def _freeze_snapshot(self, h, ctx, snapshot_id, body):
        self._require(CAP_DISPATCH, ctx)
        try:
            validate_delivery_snapshot_body(body)
        except ValidationError as exc:
            raise KernelError(exc.error) from exc
        if body.get("project_id") != ctx.scope.project_id:
            raise KernelError(scope_mismatch("snapshot body belongs to another project"))
        digest = sha256_digest(body)
        existing = self._snapshot(snapshot_id)
        if existing is not None:
            if existing["digest"] != digest:
                raise KernelError(
                    _snapshot_changed(
                        f"snapshot {snapshot_id} is already frozen with another digest"
                    )
                )
            head = self.store.get_head("delivery_snapshot", snapshot_id, "current")
            h.outcome.object_refs = (
                ObjectRef(
                    self.store.project_id, "delivery_snapshot", snapshot_id, head["revision_id"]
                ),
            )
            return
        reference_digests = self._validate_snapshot_references(body)
        basis = self._basis(body)
        required = self._required_artifact_refs(body)
        if required and self.artifact_storage is None:
            raise KernelError(
                capability_unavailable("required artifact verification is unavailable")
            )
        if required:
            # required artifact missing/unready/digest-changed -> never freeze
            self.artifact_storage.require_ready(required)
        payload = {
            "snapshot_id": snapshot_id,
            "body": body,
            "digest": digest,
            "status": "frozen",
            "evidence_mode": body["evidence_mode"],
            "reference_digests": reference_digests,
            "eligibility_basis": basis,
            "basis_digest": sha256_digest(basis),
            "created_seq": h.records.commit_seq,
        }
        r = h.records.append_revision(
            "delivery_snapshot", snapshot_id, payload, "delivery_snapshot.v1"
        )
        h.records.publish_head(r, "current")
        h.audit(
            "delivery_snapshot.frozen",
            payload={"snapshot_id": snapshot_id, "digest": digest},
            object_refs=[r.to_dict()],
        )
        h.outcome.object_refs = (r,)

    def freeze_snapshot(
        self, ctx: CommandContext, snapshot_id: str, body: dict[str, Any]
    ) -> CommandReceipt:
        def cb(h):
            self._freeze_snapshot(h, ctx, snapshot_id, body)

        return UnitOfWork(self.store, ctx, "delivery.request").execute(cb)

    def _request_approval(
        self, h, ctx, approval_id, snapshot_id, snapshot_digest, *, expires_at=None
    ):
        self._require(CAP_DISPATCH, ctx)
        snap = self._snapshot(snapshot_id)
        if snap is None:
            raise KernelError(reference_not_found("snapshot not found"))
        if snap["digest"] != snapshot_digest:
            raise KernelError(_snapshot_changed("snapshot digest mismatch"))
        if not self._snapshot_eligible(snap):
            raise KernelError(
                _snapshot_changed("decisive inputs changed since the snapshot was frozen")
            )
        problem = self._evidence_problem(snap["body"])
        if problem is not None:
            raise KernelError(problem)
        for other in self._approval_heads():
            payload, _ = self._head_payload("approval", other)
            if (
                payload
                and payload.get("snapshot_digest") == snapshot_digest
                and payload.get("status") == ApprovalStatus.PENDING.value
            ):
                # same snapshot -> return the active request, never a duplicate
                head = self.store.get_head("approval", other, "current")
                h.outcome.object_refs = (
                    ObjectRef(self.store.project_id, "approval", other, head["revision_id"]),
                )
                return
        payload = {
            "approval_id": approval_id,
            "snapshot_id": snapshot_id,
            "snapshot_digest": snapshot_digest,
            "status": ApprovalStatus.PENDING.value,
            "requested_by": ctx.scope.principal_id,
            "requested_seq": h.records.commit_seq,
            "expires_at": expires_at,
            "apply_started": False,
            "operation_id": None,
        }
        r = h.records.append_revision("approval", approval_id, payload, "approval.v1")
        h.records.publish_head(r, "current")
        self._advance_task(h, ctx, snap["body"].get("task_ref"), "delivery.request")
        h.audit(
            "approval.requested",
            payload={"approval_id": approval_id, "snapshot_digest": snapshot_digest},
            object_refs=[r.to_dict()],
        )
        h.outcome.object_refs = (r,)

    def request_approval(
        self,
        ctx: CommandContext,
        approval_id: str,
        snapshot_id: str,
        snapshot_digest: str,
        *,
        expires_at: str | None = None,
    ) -> CommandReceipt:
        def cb(h):
            self._request_approval(
                h, ctx, approval_id, snapshot_id, snapshot_digest, expires_at=expires_at
            )

        return UnitOfWork(self.store, ctx, "delivery.request").execute(cb)
