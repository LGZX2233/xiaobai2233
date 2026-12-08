"""Verification execution, human review, validity and attempt selection.

Owns acceptance/check resolution, provider-backed verification runs, trusted
human review revisions, validity assessments and the selection decision. All
verification state is append-only on the revision ledger.
"""

from __future__ import annotations

from typing import Any, Callable, Iterable, Mapping

from ...contracts import sha256_digest
from ...contracts.dto import (
    AcceptanceItem,
    CommandContext,
    CommandReceipt,
    ObjectRef,
)
from ...contracts.errors import (
    KernelError,
    evidence_stale,
    invalid_input,
    permission_denied,
    required_fact_unknown,
    stale_revision,
    verification_failed,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ..attempt.integration_inputs import assert_integration_inputs_current
from ..output_records import validate_candidate_outputs
from .common import CAP_VERIFICATION, _new_id, _utc_now


class VerificationMixin:
    """Verification runs, reviews, validity and attempt selection."""

    @staticmethod
    def _validate_candidate_attempt(attempt_ref, attempt, candidate):
        # Older host-written manifests for unscoped attempts did not carry a
        # provenance field. Public registration and native dispatch require it.
        if "attempt_ref" not in candidate and "dispatch_branch_ref" not in attempt:
            return
        if candidate.get("attempt_ref") != attempt_ref:
            raise KernelError(evidence_stale("candidate does not belong to this attempt revision"))

    def _verification_state(self, ref: ObjectRef) -> dict[str, Any] | None:
        """Latest state of a verification object (head wins over the pinned rev)."""
        payload, _ = self._head_payload(ref.object_type, ref.object_id)
        if payload is not None:
            return payload
        rev = self.store.get_revision(ref)
        return rev["payload"] if rev else None

    def _attempt_task_id(self, attempt_ref: ObjectRef) -> str | None:
        payload, _ = self._head_payload(attempt_ref.object_type, attempt_ref.object_id)
        if payload is None:
            rev = self.store.get_revision(attempt_ref)
            payload = rev["payload"] if rev else None
        ref = (payload or {}).get("task_ref")
        if isinstance(ref, Mapping) and ref.get("object_id"):
            return ref["object_id"]
        # the settle revision may not repeat task_ref; the first revision binds it
        for row in self.store.revision_payloads("attempt", attempt_ref.object_id):
            ref = row["payload"].get("task_ref")
            if isinstance(ref, Mapping) and ref.get("object_id"):
                return ref["object_id"]
        return None

    def select_attempt(
        self,
        ctx: CommandContext,
        attempt_ref: Any,
        comparison_refs: Iterable[Any],
        purpose: str,
        reason: str,
        *,
        confirmed_choice=None,
        command: str = "attempt.select",
    ) -> CommandReceipt:
        """Record an explicit choice, replacing only an acknowledged current head.

        Delivery and knowledge each have one decision per task. Replacements
        require the caller's exact expected head; no ranking or last-writer
        rule chooses between concurrent decisions.
        """
        attempt = (
            ObjectRef.from_dict(attempt_ref) if isinstance(attempt_ref, Mapping) else attempt_ref
        )
        comparisons = [self._ref_dict(r) for r in comparison_refs]

        def cb(h):
            self._require(CAP_VERIFICATION, ctx)
            if purpose not in ("delivery", "knowledge"):
                raise KernelError(invalid_input(f"unknown selection purpose {purpose!r}"))
            if not isinstance(reason, str) or not reason.strip():
                raise KernelError(invalid_input("attempt.select requires a reason"))
            if not comparisons:
                raise KernelError(invalid_input("attempt.select requires comparison refs"))
            selected = self._exact_revision(attempt.to_dict(), kind="attempt")["payload"]
            for comparison in comparisons:
                other = self._exact_revision(comparison, kind="attempt")["payload"]
                if not self._same_object(other.get("task_ref"), selected["task_ref"]):
                    raise KernelError(
                        invalid_input("comparison attempts belong to different tasks")
                    )
            if purpose == "delivery" and selected.get("status") != "completed":
                raise KernelError(verification_failed("delivery requires a completed attempt"))
            choice = confirmed_choice() if confirmed_choice else None
            verification_refs: list[dict[str, Any]] = []
            expected_heads = choice["expected_heads"] if choice else ctx.expected_heads
            if purpose == "delivery":
                if choice:
                    verification_refs = [choice["verification_ref"].to_dict()]
                else:
                    for report_id, payload in self._passed_reports_for(attempt.object_id):
                        verification_refs.append(
                            ObjectRef(
                                self.store.project_id, "verification", report_id, payload["revision_id"]
                            ).to_dict()
                        )
                if not verification_refs:
                    raise KernelError(
                        verification_failed(
                            "no current passed verification for the selected attempt"
                        )
                    )
            task_id = self._attempt_task_id(attempt)
            if not task_id:
                raise KernelError(required_fact_unknown("selected attempt has no task binding"))
            prior = self._current_selections_for(task_id, purpose)
            for old_ref, _, old_head in prior:
                if not any(
                    guard.object_ref == old_ref
                    and guard.pointer_name == "current"
                    and guard.expected_head_version == str(old_head["head_version"])
                    for guard in expected_heads
                ):
                    raise KernelError(
                        stale_revision(
                            "attempt.select replacement requires each current selection's "
                            "exact revision and expected head version; read back and choose explicitly"
                        )
                    )
            selection_id = "selection-" + sha256_digest(
                {"task_id": task_id, "purpose": purpose}
            )[:24]
            selection_head = self.store.get_head("selection", selection_id, "current")
            parent = next((ref for ref, _, _ in prior if ref.object_id == selection_id), None)
            body = {
                "selection_id": selection_id,
                "task_ref": selected["task_ref"],
                "status": "current",
                "attempt_ref": attempt.to_dict(),
                "comparison_refs": comparisons,
                "purpose": purpose,
                "reason": reason,
                "verification_refs": verification_refs,
                "decided_by": ctx.scope.principal_id,
                "decided_seq": h.records.commit_seq,
                "supersedes": [ref.to_dict() for ref, _, _ in prior],
            }
            if choice:
                body["human_choice"] = choice["record"]
            r = h.records.append_revision(
                "selection", selection_id, body, "selection.v1", parent_ref=parent
            )
            h.records.publish_head(
                r,
                "current",
                expected_head_version=str(selection_head["head_version"])
                if selection_head else "0",
            )
            for old_ref, old_payload, old_head in prior:
                if old_ref.object_id == selection_id:
                    continue
                superseded = h.records.append_revision(
                    "selection",
                    old_ref.object_id,
                    {
                        **old_payload,
                        "status": "superseded",
                        "superseded_by": r.to_dict(),
                        "superseded_seq": h.records.commit_seq,
                        "superseded_reason": reason,
                    },
                    "selection.v1",
                    parent_ref=old_ref,
                )
                h.records.publish_head(
                    superseded, "current", expected_head_version=str(old_head["head_version"])
                )
            self._advance_task_id(h, task_id, "attempt.select", strict=False)
            h.audit(
                "attempt.selected",
                payload={
                    "selection_id": selection_id,
                    "purpose": purpose,
                    "attempt_id": attempt.object_id,
                    "supersedes": body["supersedes"],
                    "reason": reason,
                },
                object_refs=[r.to_dict()],
            )
            h.outcome.object_refs = (r,)
            if choice:
                h.audit(command, {"sessionId": ctx.scope.session_id, **choice["record"]}, object_refs=[r.to_dict()])

        return UnitOfWork(self.store, ctx, command).execute(cb)

    def _current_selections_for(
        self, task_id: str, purpose: str
    ) -> list[tuple[ObjectRef, dict[str, Any], dict[str, Any]]]:
        """Active decisions, including legacy entities without a status field."""
        found = []
        for selection_id in self.store.current_head_ids("selection"):
            payload, head = self._head_payload("selection", selection_id)
            if not payload or not head or payload.get("purpose") != purpose:
                continue
            if payload.get("status", "current") != "current":
                continue
            selected_task = (payload.get("task_ref") or {}).get("object_id")
            if not selected_task and payload.get("attempt_ref"):
                selected_task = self._attempt_task_id(ObjectRef.from_dict(payload["attempt_ref"]))
            if selected_task == task_id:
                found.append(
                    (
                        ObjectRef(self.store.project_id, "selection", selection_id, head["revision_id"]),
                        payload,
                        head,
                    )
                )
        return found

    def _passed_reports_for(self, attempt_id: str) -> list[tuple[str, dict[str, Any]]]:
        found: list[tuple[str, dict[str, Any]]] = []
        for report_id in self.store.current_head_ids("verification"):
            payload, head = self._head_payload("verification", report_id)
            if not payload or not head:
                continue
            if not payload.get("passed") or payload.get("validity") != "current":
                continue
            if (payload.get("attempt_ref") or {}).get("object_id") != attempt_id:
                continue
            found.append((report_id, {**payload, "revision_id": head["revision_id"]}))
        return found

    def verification_run(
        self,
        ctx: CommandContext,
        attempt_ref: ObjectRef,
        candidate_manifest_ref: ObjectRef,
        acceptance_items: list[Any] | None = None,
        check_results: list[Any] | None = None,
        *,
        acceptance_refs: Iterable[Any] = (),
        check_provider: Callable[[list[AcceptanceItem]], list[Any]] | None = None,
        evidence_mode: str = "production",
        human_attested_check_ids: Iterable[str] = (),
    ) -> CommandReceipt:
        """Run the declared checks and persist an immutable report revision.

        A declared ``human_review`` item without a trusted human submission makes
        the report ``incomplete``; nothing is ever upgraded to passed by absence.

        ``human_attested_check_ids`` is the C2 trustee channel: it lets a
        *trusted* principal state that a human_review item was attested outside
        the human-only ``verification.record_review`` command. Supplying it is
        refused unless the principal is on the composition-time
        ``trusted_human_check_principals`` whitelist, so a machine actor can
        never claim "I looked".
        """
        self._require(CAP_VERIFICATION, ctx)
        if (
            human_attested_check_ids
            and ctx.scope.principal_id not in self.trusted_human_check_principals
        ):
            raise KernelError(
                permission_denied(
                    "human_attested_check_ids require a trusted human check principal"
                )
            )
        acceptance_refs = tuple(acceptance_refs)
        prepared_checks = list(check_results or [])
        provider_basis = None
        verification_operation_id = None
        # C4 sweep results: only populated when a provider ran, but declared up
        # front so the main callback can reference them on every path.
        validity_errors: list[dict[str, Any]] = []
        stale_marks: list[dict[str, Any]] = []
        if check_provider is not None:
            replay = UnitOfWork(self.store, ctx, "verification.run")._check_idempotency()
            if replay is not None:
                return replay
            items = self._resolve_items(list(acceptance_items or []), list(acceptance_refs))
            attempt = self._exact_revision(attempt_ref.to_dict(), kind="attempt")
            candidate = self._exact_revision(
                candidate_manifest_ref.to_dict(), kind="candidate_manifest"
            )
            self._validate_candidate_attempt(attempt_ref.to_dict(), attempt["payload"], candidate["payload"])
            assert_integration_inputs_current(self.store, attempt["payload"])
            validate_candidate_outputs(self.store, attempt["payload"], candidate["payload"])
            provider_basis = sha256_digest(
                {"items": flow.acceptance_basis(items), "candidate": candidate["digest"]}
            )
            from ...data.queries.service import QueryService

            # C4: the staleness sweep covers every report bound to the same
            # candidate *or* the same attempt -- a sibling-candidate report of
            # this attempt goes stale on the same basis drift. Each receipt is
            # received and checked instead of dropped: a rejected validity
            # check is recorded on the claim (durable audit structure, no new
            # RPC), and reports the sweep found stale are remembered so the
            # new report can record the supersession.
            for old in QueryService(self.store).latest_revisions("verification"):
                old_candidate = old["payload"].get("candidate_manifest_ref", {})
                old_attempt = old["payload"].get("attempt_ref", {})
                if not (
                    old_candidate.get("object_id") == candidate_manifest_ref.object_id
                    or old_attempt.get("object_id") == attempt_ref.object_id
                ):
                    continue
                old_ref = ObjectRef(
                    self.store.project_id, "verification", old["object_id"], old["revision_id"]
                )
                receipt = self.check_validity(
                    self._derive(
                        ctx, "validity:" + old["object_id"], {"basis": provider_basis}
                    ),
                    old_ref,
                )
                if receipt.status == "rejected":
                    # never swallow a rejected validity receipt: record it so
                    # the run explains its own sweep. Transient (retryable)
                    # failures still raise out of check_validity untouched.
                    validity_errors.append(
                        {
                            "verification_id": old["object_id"],
                            "error": receipt.error.to_dict() if receipt.error else None,
                        }
                    )
                    continue
                if receipt.object_refs:
                    marked = self.store.get_revision(receipt.object_refs[0])
                    marked_payload = marked["payload"] if marked else {}
                    if marked_payload.get("validity") == "stale":
                        stale_marks.append(
                            {
                                "verification_id": old["object_id"],
                                "reasons": list(marked_payload.get("validity_reasons", [])),
                            }
                        )
            verification_operation_id = (
                "verify-"
                + sha256_digest({"principal": ctx.scope.principal_id, "key": ctx.idempotency_key})[
                    :20
                ]
            )

            def claim_cb(h):
                r = h.records.append_revision(
                    "verification_operation",
                    verification_operation_id,
                    {
                        "operation_id": verification_operation_id,
                        "status": "running",
                        "basis_digest": provider_basis,
                        "attempt_ref": attempt_ref.to_dict(),
                        "candidate_manifest_ref": candidate_manifest_ref.to_dict(),
                        "acceptance_refs": [self._ref_dict(ref) for ref in acceptance_refs],
                        "validity_check_errors": validity_errors,
                    },
                    "verification_operation.v1",
                )
                h.records.publish_head(r, "current")
                if validity_errors:
                    h.audit(
                        "verification.validity_scan_failed",
                        payload={
                            "operation_id": verification_operation_id,
                            "failures": validity_errors,
                        },
                        object_refs=[r.to_dict()],
                    )
                h.outcome.object_refs = (r,)
                h.outcome.operation_id = verification_operation_id

            claim = UnitOfWork(
                self.store,
                self._derive(ctx, "verify-claim", {"input_hash": ctx.input_hash}),
                "verification.claim",
            )
            claimed = claim.execute(claim_cb)
            if claimed.status != "accepted" or not claim.did_commit:
                return claimed
            try:
                if hasattr(check_provider, "run"):
                    prepared_checks.extend(
                        check_provider.run(
                            ctx.scope, attempt_ref, candidate_manifest_ref, acceptance_refs
                        )
                    )
                else:
                    prepared_checks.extend(check_provider(items) or ())
            except Exception as exc:
                self._verification_operation_outcome(
                    ctx,
                    verification_operation_id,
                    "unknown",
                    {"type": type(exc).__name__, "message": str(exc)},
                )
                raise KernelError(
                    required_fact_unknown(
                        "verification provider failed; inspect operation.status before a new run"
                    )
                ) from exc

        def cb(h):
            self._require(CAP_VERIFICATION, ctx)
            attempt = self._exact_revision(attempt_ref.to_dict(), kind="attempt")
            candidate = self._exact_revision(
                candidate_manifest_ref.to_dict(), kind="candidate_manifest"
            )
            self._validate_candidate_attempt(attempt_ref.to_dict(), attempt["payload"], candidate["payload"])
            assert_integration_inputs_current(self.store, attempt["payload"])
            validate_candidate_outputs(self.store, attempt["payload"], candidate["payload"])
            items = self._resolve_items(list(acceptance_items or []), list(acceptance_refs))
            if provider_basis is not None and provider_basis != sha256_digest(
                {"items": flow.acceptance_basis(items), "candidate": candidate["digest"]}
            ):
                raise KernelError(evidence_stale("verification inputs changed while provider ran"))
            if not items:
                raise KernelError(
                    required_fact_unknown("verification has no acceptance items to check")
                )
            # A required item with no check source at all means the checks never
            # ran. Recording that as an "incomplete but current" report would let
            # an unexecuted verification look like a executed-and-inconclusive
            # one, so refuse instead and keep not_run separate from incomplete.
            if (
                check_provider is None
                and not prepared_checks
                and any(i.required for i in items)
            ):
                raise KernelError(
                    required_fact_unknown(
                        "no checks were produced: no check provider is configured "
                        "and no check results were supplied"
                    )
                )
            checks = self._resolve_checks(prepared_checks, items, None)
            attested = set(human_attested_check_ids)

            cand_payload, cand_head = self._head_payload(
                candidate_manifest_ref.object_type, candidate_manifest_ref.object_id
            )
            candidate_digest = (
                (cand_payload or {}).get("candidate_digest")
                or (cand_payload or {}).get("digest")
                or candidate_manifest_ref.revision_id
            )
            stale_candidate = (
                cand_head is not None
                and cand_head["revision_id"] != candidate_manifest_ref.revision_id
            )
            outcome = flow.evaluate_verification(
                items,
                checks,
                evidence_mode=evidence_mode,
                expected_candidate_digest=candidate_digest,
                human_attested_check_ids=attested,
            )
            reasons = list(outcome.reasons)
            incomplete = list(outcome.incomplete_reasons)
            stale_acceptance = any(
                (self.store.get_head(ref["object_type"], ref["object_id"], "current") or {}).get(
                    "revision_id"
                )
                != ref["revision_id"]
                for ref in (self._ref_dict(raw) for raw in acceptance_refs)
            )
            if stale_candidate or stale_acceptance:
                reason = (
                    "stale candidate manifest" if stale_candidate else "stale acceptance revision"
                )
                reasons.append(reason)
                incomplete.append(reason)
                outcome = flow.VerificationOutcome(
                    "incomplete", False, tuple(reasons), tuple(incomplete)
                )

            report_id = _new_id("verification")
            # C4: reports this run's sweep found stale are superseded by the
            # new report; record the relationship on the new report itself.
            supersedes: list[dict[str, Any]] = []
            for mark in stale_marks:
                old_payload, old_head = self._head_payload(
                    "verification", mark["verification_id"]
                )
                if old_payload is not None and old_head is not None:
                    supersedes.append(
                        ObjectRef(
                            self.store.project_id,
                            "verification",
                            mark["verification_id"],
                            old_head["revision_id"],
                        ).to_dict()
                    )
            payload = {
                "verification_id": report_id,
                "attempt_ref": attempt_ref.to_dict(),
                "candidate_manifest_ref": candidate_manifest_ref.to_dict(),
                "candidate_digest": candidate_digest,
                "acceptance_refs": [self._ref_dict(r) for r in acceptance_refs],
                "acceptance_basis": flow.acceptance_basis(items),
                "checks": [self._check_dict(c) for c in checks],
                "human_attested_check_ids": sorted(attested),
                "evidence_mode": evidence_mode,
                "result": outcome.status,
                "passed": outcome.passed,
                "validity": "current",
                "complete": outcome.complete,
                "reasons": reasons,
                "incomplete_reasons": list(outcome.incomplete_reasons),
                "supersedes": supersedes,
                "created_seq": h.records.commit_seq,
            }
            r = h.records.append_revision("verification", report_id, payload, "verification.v1")
            h.records.publish_head(r, "current")
            task_id = self._attempt_task_id(attempt_ref)
            if task_id:
                # one task revision per transaction: the run moves the task to
                # verifying; attempt.select later publishes delivery_ready
                self._advance_task_id(h, task_id, "verification.run", strict=False)
            h.audit(
                "verification.recorded",
                payload={"verification_id": report_id, "result": outcome.status},
                object_refs=[r.to_dict()],
            )
            # C4: append a superseded pointer to every report this run's sweep
            # found stale (same style as _supersede_approvals_for; append-only,
            # earlier revisions stay untouched).
            for mark in stale_marks:
                old_payload, old_head = self._head_payload(
                    "verification", mark["verification_id"]
                )
                if old_payload is None or old_head is None:
                    continue
                pointer = h.records.append_revision(
                    "verification",
                    mark["verification_id"],
                    {
                        **old_payload,
                        "superseded_by": r.to_dict(),
                        "superseded_reasons": mark["reasons"],
                        "superseded_at": _utc_now(),
                    },
                    "verification.v1",
                )
                h.records.publish_head(
                    pointer, "current", expected_head_version=str(old_head["head_version"])
                )
                h.audit(
                    "verification.superseded",
                    payload={
                        "verification_id": mark["verification_id"],
                        "superseded_by": report_id,
                        "reasons": mark["reasons"],
                    },
                    object_refs=[pointer.to_dict()],
                )
            h.outcome.object_refs = (r,)
            if verification_operation_id is not None:
                prior, head = self._head_payload(
                    "verification_operation", verification_operation_id
                )
                op = h.records.append_revision(
                    "verification_operation",
                    verification_operation_id,
                    {
                        **prior,
                        "status": "succeeded",
                        "verification_ref": r.to_dict(),
                        "result": outcome.status,
                    },
                    "verification_operation.v1",
                )
                h.records.publish_head(op, "current", str(head["head_version"]))
                h.outcome.operation_id = verification_operation_id

        receipt = UnitOfWork(self.store, ctx, "verification.run").execute(cb)
        if receipt.status == "rejected" and verification_operation_id is not None:
            self._verification_operation_outcome(
                ctx, verification_operation_id, "failed", receipt.error.to_dict()
            )
        return receipt

    def _verification_operation_outcome(self, ctx, operation_id, status, error):
        def cb(h):
            prior, head = self._head_payload("verification_operation", operation_id)
            if prior["status"] != "running":
                return
            r = h.records.append_revision(
                "verification_operation",
                operation_id,
                {**prior, "status": status, "error": error},
                "verification_operation.v1",
            )
            h.records.publish_head(r, "current", str(head["head_version"]))
            h.outcome.object_refs = (r,)

        UnitOfWork(
            self.store,
            self._derive(ctx, "verify-outcome", {"status": status, "error": error}),
            "verification.outcome",
        ).execute(cb)
