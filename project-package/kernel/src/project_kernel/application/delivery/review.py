"""Human review, validity checks and acceptance/check resolution.

These commands are separate from verification execution: a review is a trusted
human observation, while a verification run is provider-backed. Both persist
append-only revisions and share the delivery base's read/guard plumbing.
"""

from __future__ import annotations

from typing import Any, Callable, Iterable, Mapping

from ...contracts.dto import (
    AcceptanceItem,
    CheckResult,
    CommandContext,
    CommandReceipt,
    ObjectRef,
)
from ...contracts.errors import (
    KernelError,
    evidence_stale,
    invalid_input,
    reference_not_found,
    required_fact_unknown,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from .common import CAP_VERIFICATION, _utc_now


class ReviewMixin:
    """Record human review, assess validity and resolve acceptance checks."""

    def record_review(
        self,
        ctx: CommandContext,
        verification_ref: ObjectRef,
        check_id: str,
        candidate_digest: str,
        result: str,
        evidence_refs: Iterable[Any],
        reason: str,
        *,
        is_human: bool,
    ) -> CommandReceipt:
        """Trusted-human check submission.

        Appends a new report revision bound to the action/candidate/reason and
        leaves the previous report revision untouched. Against an existing
        check with the same id a human pass only supplements (the prior check
        stays decisive); replacing it requires a human fail override, which is
        persisted with the overridden check and the mandatory reason. The
        report's validity is recomputed from the decisive basis, never reset.
        """
        evidence = [self._ref_dict(r) for r in evidence_refs]

        def cb(h):
            self._require_human(is_human)
            self._require(CAP_VERIFICATION, ctx)
            if result not in ("pass", "fail"):
                raise KernelError(invalid_input(f"unknown review result {result!r}"))
            if not evidence:
                raise KernelError(invalid_input("record_review requires evidence_refs"))
            if not reason:
                raise KernelError(invalid_input("record_review requires a reason"))
            current, head = self._head_payload(
                verification_ref.object_type, verification_ref.object_id
            )
            if current is None or head is None:
                raise KernelError(reference_not_found("verification report not found"))
            if current.get("candidate_digest") != candidate_digest:
                raise KernelError(
                    evidence_stale("review candidate digest does not match the report")
                )
            item = self._find_item(current, check_id)
            if item is None:
                raise KernelError(
                    reference_not_found(f"no declared acceptance item {check_id} in this report")
                )
            human = CheckResult(
                check_id=check_id,
                recipe_ref=ObjectRef.from_dict(item["recipe_ref"]),
                candidate_digest=candidate_digest,
                result=result,
                evidence_refs=tuple(ObjectRef.from_dict(r) for r in evidence),
                evidence_mode=current.get("evidence_mode", "production"),
            )
            attested = set(current.get("human_attested_check_ids", [])) | {check_id}
            human_dict = self._check_dict(human)
            prior_checks = list(current.get("checks", []))
            existing = next(
                (c for c in prior_checks if c.get("check_id") == check_id), None
            )
            review = {
                "check_id": check_id,
                "result": result,
                "reason": reason,
                "reviewer": ctx.scope.principal_id,
                "reviewed_at": _utc_now(),
                "evidence_refs": evidence,
            }
            if existing is None:
                checks = prior_checks + [human_dict]
                review["mode"] = "record"
            elif result == "pass":
                # C3: a human pass only ever supplements an existing check. It
                # is appended as an independent check fact; the provider check
                # stays first for its id and therefore remains the decisive
                # conclusion for evaluate_verification. In particular a human
                # pass can never silently cure a non-pass provider check.
                checks = prior_checks + [human_dict]
                review["mode"] = "supplement"
                if existing.get("result") != result:
                    review["note"] = (
                        "human pass supplements the existing check without replacing it"
                    )
            elif existing.get("result") == "pass":
                # C3: overriding a passing provider check with a human fail is
                # allowed, but never silently: the human check is placed first
                # (it governs the item), the provider check is preserved as a
                # fact, and the override is persisted together with the
                # mandatory review reason.
                checks = [c for c in prior_checks if c.get("check_id") != check_id]
                checks += [human_dict, existing]
                review["mode"] = "override"
                review["overridden_check"] = existing
            else:
                # agreeing/conclusive-preserving submission: supplement.
                checks = prior_checks + [human_dict]
                review["mode"] = "supplement"
            items = self._items_from_basis(current)
            outcome = flow.evaluate_verification(
                items,
                self._checks_from_dicts(checks),
                evidence_mode=current.get("evidence_mode", "production"),
                expected_candidate_digest=current.get("candidate_digest"),
                human_attested_check_ids=attested,
            )
            # C3: recompute validity from the decisive basis instead of
            # unconditionally resetting to current. Same drift logic as
            # check_validity: while the acceptance basis or candidate the
            # report was judged against has moved, the report stays stale --
            # a human review must not cure basis drift it did not re-examine.
            drift: list[str] = []
            basis_items = self._resolve_items(
                [], current.get("acceptance_refs", []), current=True
            )
            if basis_items and flow.acceptance_basis(basis_items) != current.get(
                "acceptance_basis"
            ):
                drift.append("acceptance basis changed")
            cand_ref = current.get("candidate_manifest_ref")
            if cand_ref:
                cand_payload, _ = self._head_payload(
                    cand_ref["object_type"], cand_ref["object_id"]
                )
                if cand_payload is not None:
                    digest = cand_payload.get("candidate_digest") or cand_payload.get("digest")
                    if digest is not None and digest != current.get("candidate_digest"):
                        drift.append("candidate changed")
            validity = "stale" if drift else "current"
            new = {
                **current,
                "previous_ref": self._revision_ref(verification_ref, head).to_dict(),
                "checks": checks,
                "human_attested_check_ids": sorted(attested),
                "result": outcome.status,
                "passed": outcome.passed,
                "complete": outcome.complete,
                "reasons": list(outcome.reasons),
                "incomplete_reasons": list(outcome.incomplete_reasons),
                "validity": validity,
                "validity_reasons": drift,
                "review": review,
            }
            r = h.records.append_revision(
                "verification", verification_ref.object_id, new, "verification.v1"
            )
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            h.audit(
                "verification.review_recorded",
                payload={
                    "verification_id": verification_ref.object_id,
                    "check_id": check_id,
                    "result": result,
                    "mode": review["mode"],
                },
                object_refs=[r.to_dict()],
            )
            h.outcome.object_refs = (r,)

        return UnitOfWork(self.store, ctx, "verification.record_review").execute(cb)

    def check_validity(self, ctx: CommandContext, verification_ref: ObjectRef) -> CommandReceipt:
        """Re-compare the decisive basis and append a validity assessment.

        Changing the acceptance basis or the candidate makes the report stale and
        supersedes approvals that still reference it; unrelated edits do not.
        """

        def cb(h):
            self._require(CAP_VERIFICATION, ctx)
            current, head = self._head_payload(
                verification_ref.object_type, verification_ref.object_id
            )
            if current is None or head is None:
                raise KernelError(reference_not_found("verification report not found"))
            items = self._resolve_items([], current.get("acceptance_refs", []), current=True)
            reasons: list[str] = []
            if items and flow.acceptance_basis(items) != current.get("acceptance_basis"):
                reasons.append("acceptance basis changed")
            cand_ref = current.get("candidate_manifest_ref")
            if cand_ref:
                cand_payload, _ = self._head_payload(cand_ref["object_type"], cand_ref["object_id"])
                if cand_payload is not None:
                    digest = cand_payload.get("candidate_digest") or cand_payload.get("digest")
                    if digest is not None and digest != current.get("candidate_digest"):
                        reasons.append("candidate changed")
            validity = "stale" if reasons else "current"
            if validity == current.get("validity"):
                h.audit(
                    "verification.validity_checked",
                    payload={"verification_id": verification_ref.object_id, "validity": validity},
                )
                return
            new = {
                **current,
                "previous_ref": self._revision_ref(verification_ref, head).to_dict(),
                "validity": validity,
                "validity_reasons": reasons,
                "assessed_seq": h.records.commit_seq,
            }
            r = h.records.append_revision(
                "verification", verification_ref.object_id, new, "verification.v1"
            )
            h.records.publish_head(r, "current", expected_head_version=str(head["head_version"]))
            if validity == "stale":
                self._supersede_approvals_for(h, ctx, verification_ref.object_id, reasons)
            h.outcome.object_refs = (r,)

        # The unit of work names the operation it performs. Reusing
        # "verification.run" here made an internal re-assessment indistinguishable
        # from a real verification run in receipts and audit events.
        return UnitOfWork(self.store, ctx, "verification.check_validity").execute(cb)

    def _resolve_items(
        self, provided: list[Any], acceptance_refs: list[Any], *, current: bool = False
    ) -> list[AcceptanceItem]:
        items: list[AcceptanceItem] = []
        for raw in provided:
            items.append(raw if isinstance(raw, AcceptanceItem) else self._item_from_dict(raw))
        for raw in acceptance_refs:
            ref = raw if isinstance(raw, ObjectRef) else ObjectRef.from_dict(raw)
            rev = None
            if current:
                head = self.store.get_head(ref.object_type, ref.object_id, "current")
                if head is not None:
                    rev = self.store.get_revision(
                        ObjectRef(
                            self.store.project_id,
                            ref.object_type,
                            ref.object_id,
                            head["revision_id"],
                        )
                    )
            if rev is None:
                rev = self.store.get_revision(ref)
            if rev is None:
                raise KernelError(
                    reference_not_found(f"acceptance {ref.object_id}@{ref.revision_id} not found")
                )
            payload = rev["payload"]
            if isinstance(payload, list):
                declared = payload
            elif isinstance(payload, Mapping) and "acceptance_items" in payload:
                declared = payload["acceptance_items"]
            elif isinstance(payload, Mapping) and "item_id" in payload:
                declared = [payload]
            else:
                raise KernelError(
                    required_fact_unknown(
                        f"acceptance {ref.object_id} declares no acceptance items"
                    )
                )
            for entry in declared:
                items.append(self._item_from_dict(entry))
        return items

    def _items_from_basis(self, report: Mapping[str, Any]) -> list[AcceptanceItem]:
        return [
            self._item_from_dict(i) for i in report.get("acceptance_basis", {}).get("items", [])
        ]

    @staticmethod
    def _item_from_dict(raw: Mapping[str, Any]) -> AcceptanceItem:
        return AcceptanceItem(
            item_id=raw["item_id"],
            requirement_ref=ObjectRef.from_dict(raw["requirement_ref"]),
            recipe_ref=ObjectRef.from_dict(raw["recipe_ref"]),
            required=raw.get("required", True),
            evidence_type=raw.get("evidence_type", "automated_test"),
            criterion=raw.get("criterion", ""),
        )

    def _resolve_checks(
        self,
        provided: list[Any],
        items: list[AcceptanceItem],
        check_provider: Callable[[list[AcceptanceItem]], list[Any]] | None,
    ) -> list[CheckResult]:
        checks: list[CheckResult] = []
        for raw in provided:
            checks.append(raw if isinstance(raw, CheckResult) else self._check_from_dict(raw))
        if check_provider is not None:
            for raw in check_provider(items) or ():
                checks.append(raw if isinstance(raw, CheckResult) else self._check_from_dict(raw))
        return checks

    @staticmethod
    def _check_from_dict(raw: Mapping[str, Any]) -> CheckResult:
        return CheckResult(
            check_id=raw["check_id"],
            recipe_ref=ObjectRef.from_dict(raw["recipe_ref"]),
            subject_ref=ObjectRef.from_dict(raw["subject_ref"]) if raw.get("subject_ref") else None,
            candidate_digest=raw.get("candidate_digest"),
            result=raw.get("result", "unknown"),
            evidence_refs=tuple(ObjectRef.from_dict(r) for r in raw.get("evidence_refs", [])),
            evidence_mode=raw.get("evidence_mode", "test"),
        )

    @staticmethod
    def _check_dict(check: CheckResult) -> dict[str, Any]:
        return check.to_dict()

    @staticmethod
    def _checks_from_dicts(raws: Iterable[Mapping[str, Any]]) -> list[CheckResult]:
        return [ReviewMixin._check_from_dict(r) for r in raws]

    @staticmethod
    def _find_item(report: Mapping[str, Any], check_id: str) -> dict[str, Any] | None:
        for item in report.get("acceptance_basis", {}).get("items", []):
            if item.get("item_id") == check_id:
                return item
        return None

    def _revision_ref(self, ref: ObjectRef, head: Mapping[str, Any] | None) -> ObjectRef:
        revision_id = head["revision_id"] if head is not None else ref.revision_id
        return ObjectRef(ref.project_id, ref.object_type, ref.object_id, revision_id)
