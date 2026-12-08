"""Exact candidate comparisons and trusted human adoption through K-DELIVERY.

Comparisons never rank candidates. Adoption commits an intent before invoking
the existing approval/apply spine; replay never invokes an external write.
"""

from __future__ import annotations

import hashlib
from collections.abc import Mapping

from jsonschema import ValidationError

from ...contracts import ArtifactRef, ObjectRef, sha256_digest
from ...contracts.dto import CommandContext
from ...contracts.errors import (
    KernelError,
    invalid_input,
    permission_denied,
    required_fact_unknown,
    stale_revision,
)
from ...data.store.uow import UnitOfWork
from ..attempt.service import _scope_snapshot
from ..design.references import current
from ..security import require_scope
from .checker import ExecutionFlowCheckerService
from .checker_analysis import CHECKER_SCHEMA, CHECKER_VERSION
from .contracts import validate_contract
from .root_snapshot import canonical_path, file_bytes

SCHEMA = "execution_flow.candidates.v0.1.0"
COMPARISON = "execution_flow_comparison"
PROPOSAL = "execution_flow_adoption_proposal"
ADOPTION = "execution_flow_adoption"
PREPARE_CHECKED_CANDIDATE = "prepare-checked-candidate"
CHECKED_CANDIDATE_CAPABILITY = "host.project-workbench.checked-candidate"
CHECKED_CANDIDATE_LINK = "execution_flow_checked_candidate_link"
FACT_FIELDS = (
    "task_ref", "baseline_ref", "acceptance_ref", "environment_digest",
    "provider_model_digest", "prompt_runbook_digest", "tool_capability_digest",
    "input_digest", "budget_digest",
)
COMPARISON_FACT_FIELDS = (*FACT_FIELDS, "checker_version", "checker_principal")


class ExecutionFlowCandidateService:
    def __init__(self, store, delivery=None, *, artifact_verifier=None, trusted_human_principals=(),
                 trusted_checker_principals=()):
        if delivery is not None and delivery.store is not store:
            raise ValueError("candidate and delivery services must share the same Store")
        self.store, self.delivery = store, delivery
        self.artifact_verifier = artifact_verifier
        self.trusted_human_principals = frozenset(trusted_human_principals)
        self.checker = ExecutionFlowCheckerService(store, trusted_checker_principals=trusted_checker_principals)

    def _bound(self, ctx, payload, command):
        return CommandContext(ctx.scope, ctx.command_id, ctx.idempotency_key,
                              sha256_digest({"command": command, "payload": payload,
                                             "scope": _scope_snapshot(ctx.scope),
                                             "expected_heads": [h.to_dict() for h in ctx.expected_heads]}),
                              ctx.expected_heads)

    @staticmethod
    def _shape(payload, required):
        if not isinstance(payload, Mapping) or set(payload) != set(required):
            raise KernelError(invalid_input("invalid candidate command shape"))

    @staticmethod
    def _text(value):
        if not isinstance(value, str) or not value.strip() or len(value) > 16384:
            raise KernelError(invalid_input("candidate explanation must be nonempty bounded text"))

    def _exact(self, raw, kind, *, current=False):
        ref, row = self.checker._exact(raw, kind)
        if current:
            head = self.store.get_head(kind, ref.object_id, "current")
            if not head or head["revision_id"] != ref.revision_id:
                raise KernelError(stale_revision("candidate exact reference is no longer current"))
        return ref, row

    def _raw(self, ref):
        return self.checker._raw(ref)

    @staticmethod
    def _unknown(value):
        if value is None or value == "unknown":
            return True
        if isinstance(value, Mapping):
            return not value or any(ExecutionFlowCandidateService._unknown(v) for v in value.values())
        if isinstance(value, list):
            return any(ExecutionFlowCandidateService._unknown(v) for v in value)
        return False

    @staticmethod
    def _candidate_material(candidate):
        return {
            "attempt_ref": candidate["attempt_ref"],
            "after_snapshot_ref": candidate["after_snapshot_ref"],
            "change_manifest_ref": candidate["change_manifest_ref"],
            "files_digest": candidate["files_digest"],
            "artifacts": candidate["artifacts"],
            "artifact_bindings": candidate["artifact_bindings"],
        }

    def _validate_artifacts(self, candidate, after):
        artifacts = candidate.get("artifacts")
        bindings = candidate.get("artifact_bindings")
        if not isinstance(artifacts, list) or not isinstance(bindings, list) or not artifacts:
            raise KernelError(invalid_input("candidate must declare artifact bindings"))
        artifact_map = {}
        for raw in artifacts:
            if not isinstance(raw, Mapping) or set(raw) != {"artifact_id", "sha256", "size_bytes", "media_type", "required"}:
                raise KernelError(invalid_input("candidate artifact reference shape is invalid"))
            try:
                ref = ArtifactRef(**raw)
            except (TypeError, ValueError, KeyError) as exc:
                raise KernelError(invalid_input("candidate artifact reference is invalid")) from exc
            if ref.artifact_id in artifact_map:
                raise KernelError(invalid_input("candidate contains duplicate artifacts"))
            artifact_map[ref.artifact_id] = (raw, ref)
        if len(bindings) != len(artifacts):
            raise KernelError(invalid_input("every candidate artifact needs one root binding"))
        snapshot_files = file_bytes(after)
        seen_paths = set()
        seen_artifacts = set()
        storage = self.delivery.artifact_storage if self.delivery is not None else None
        if self.artifact_verifier is None and storage is None:
            raise KernelError(invalid_input("candidate artifact verification requires artifact storage"))
        for binding in bindings:
            if not isinstance(binding, Mapping) or set(binding) != {"relative_path", "artifact_ref"}:
                raise KernelError(invalid_input("candidate artifact binding shape is invalid"))
            try:
                path = canonical_path(binding["relative_path"])
                artifact = binding["artifact_ref"]
                ref = ArtifactRef(**artifact)
            except (TypeError, ValueError, KeyError) as exc:
                raise KernelError(invalid_input("candidate artifact binding is invalid")) from exc
            if path in seen_paths or ref.artifact_id in seen_artifacts:
                raise KernelError(invalid_input("candidate artifact bindings must be unique"))
            if ref.artifact_id not in artifact_map or artifact_map[ref.artifact_id][0] != artifact:
                raise KernelError(invalid_input("candidate binding artifact is not in its artifact set"))
            expected = snapshot_files.get(path)
            if expected is None:
                raise KernelError(invalid_input("candidate artifact path is absent from checked root"))
            try:
                ready = (self.artifact_verifier(artifact) if self.artifact_verifier is not None
                         else storage.verify(ref, isolate=False)["ok"])
            except (OSError, TypeError, ValueError) as exc:
                raise KernelError(invalid_input("candidate artifact is not ready or readable")) from exc
            if not ready:
                raise KernelError(invalid_input("candidate artifact is not ready or readable"))
            if len(expected) != int(ref.size_bytes) or hashlib.sha256(expected).hexdigest() != ref.sha256:
                raise KernelError(invalid_input("candidate artifact bytes differ from checked root"))
            seen_paths.add(path)
            seen_artifacts.add(ref.artifact_id)
        if seen_artifacts != set(artifact_map):
            raise KernelError(invalid_input("candidate artifact set is not fully root-bound"))

    def _checked_root(self, scope, receipt_pin, attempt_ref):
        _, receipt_row = self._exact(receipt_pin, "execution_flow_checker_receipt", current=True)
        receipt = receipt_row["payload"]
        original = self.store.revision_payloads("attempt", attempt_ref.object_id)[0]["payload"]
        if (receipt_row["principal_id"] not in self.checker.trusted_checker_principals
                or receipt_row["principal_id"] == original.get("dispatch_principal_id")
                or receipt_row["payload_schema"] != CHECKER_SCHEMA):
            raise KernelError(permission_denied("candidate requires trusted independent checker receipt"))
        inputs = receipt.get("inputs", {})
        if inputs.get("attempt_ref") != self._raw(attempt_ref):
            raise KernelError(invalid_input("checker receipt belongs to another candidate attempt"))
        if not inputs.get("before_snapshot_ref") or not inputs.get("after_snapshot_ref") or not receipt.get("manifest_ref"):
            raise KernelError(required_fact_unknown("checker receipt lacks root snapshots or a change manifest"))
        _, root = self.checker._inputs(scope, inputs)
        _, after_row = self._exact(inputs["after_snapshot_ref"], "execution_flow_root_snapshot")
        after = after_row["payload"]
        if after.get("execution_root_ref") != root:
            raise KernelError(invalid_input("after snapshot belongs to another execution root"))
        if self.checker._snapshot(after["execution_root_ref"]) != after:
            raise KernelError(stale_revision("actual execution root drifted since the independent check"))
        _, manifest = self._exact(receipt["manifest_ref"], "execution_flow_change_manifest")
        if (manifest["payload"].get("inputs") != inputs
                or manifest["payload"].get("checker_version") != receipt.get("checker_version")):
            raise KernelError(invalid_input("candidate change manifest is not the checked manifest"))
        if receipt.get("checker_version") == CHECKER_VERSION:
            reproduced = self.checker.reproduce(scope, receipt_pin)
            if not reproduced["matches"] or reproduced["verdict"] != receipt.get("verdict"):
                raise KernelError(invalid_input("checker result cannot be reproduced from saved evidence"))
        return receipt, after, receipt_row["principal_id"]

    def prepare_checked_candidate(self, ctx, payload):
        """Freeze reproducible independent evidence alongside the original candidate."""
        require_scope(self.store, ctx.scope, CHECKED_CANDIDATE_CAPABILITY)
        require_scope(self.store, ctx.scope, "project.read")
        self._shape(payload, ("workBindingRef", "sourceCandidateRef", "checkerReceiptRef", "artifactBindings"))
        bindings = payload["artifactBindings"]
        if not isinstance(bindings, list) or not 1 <= len(bindings) <= 100:
            raise KernelError(invalid_input("expected 1–100 registered artifact bindings"))
        for binding in bindings:
            self._shape(binding, ("relativePath", "registrationRef"))

        def write(h):
            _, work_binding = self._exact(payload["workBindingRef"], "project_work_formal_binding", current=True)
            _, source = self._exact(payload["sourceCandidateRef"], "candidate_manifest", current=True)
            candidate = source["payload"]
            attempt_ref, attempt = current(self.store, candidate["attempt_ref"], "attempt")
            attempt = attempt["payload"]
            bound_task = ObjectRef.from_dict(work_binding["payload"]["taskRef"])
            task = ObjectRef.from_dict(attempt["task_ref"])
            if (bound_task.project_id != task.project_id or bound_task.object_id != task.object_id
                    or attempt.get("status") != "completed" or attempt.get("mode") != ctx.scope.mode):
                raise KernelError(invalid_input("candidate must bind a completed attempt on this work and mode"))
            receipt, after, _ = self._checked_root(ctx.scope, payload["checkerReceiptRef"], attempt_ref)
            if receipt.get("checker_version") != CHECKER_VERSION:
                raise KernelError(required_fact_unknown("checker version unavailable for reproduction"))
            checked_bindings = []
            for binding in bindings:
                _, row = self._exact(binding["registrationRef"], "artifact")
                registration = row["payload"]
                if registration.get("source_ref") != attempt_ref.to_dict():
                    raise KernelError(invalid_input("registered artifact belongs to another attempt"))
                checked_bindings.append({"relative_path": binding["relativePath"],
                                         "artifact_ref": registration.get("artifact")})
            checked = {"attempt_ref": attempt_ref.to_dict(), "artifacts": candidate["artifacts"],
                       "output_entry_ids": candidate.get("output_entry_ids", []),
                       "after_snapshot_ref": receipt["inputs"]["after_snapshot_ref"],
                       "change_manifest_ref": receipt["manifest_ref"], "files_digest": after["files_digest"],
                       "artifact_bindings": sorted(checked_bindings, key=lambda item: str(item["relative_path"]))}
            self._validate_artifacts(checked, after)
            checked["candidate_digest"] = sha256_digest(self._candidate_material(checked))
            target = self._immutable_candidate_record(
                h, "candidate_manifest", "checked-" + checked["candidate_digest"], checked,
            )
            lineage = {"workBindingRef": payload["workBindingRef"], "sourceCandidateRef": payload["sourceCandidateRef"],
                       "checkerReceiptRef": payload["checkerReceiptRef"], "checkedCandidateRef": self._raw(target),
                       "artifactBindings": sorted(bindings, key=lambda item: item["relativePath"])}
            link = self._immutable_candidate_record(
                h, CHECKED_CANDIDATE_LINK, "check-link-" + sha256_digest(lineage), lineage,
            )
            h.outcome.object_refs = (target, link)
            h.audit(f"workbench.{PREPARE_CHECKED_CANDIDATE}", object_refs=[target.to_dict(), link.to_dict()])

        return UnitOfWork(self.store, self._bound(ctx, payload, PREPARE_CHECKED_CANDIDATE),
                          f"workbench.{PREPARE_CHECKED_CANDIDATE}").execute(write)

    def _immutable_candidate_record(self, h, kind, oid, body):
        head = self.store.get_head(kind, oid, "current")
        if head is not None:
            ref = ObjectRef(self.store.project_id, kind, oid, head["revision_id"])
            if self.store.get_revision(ref)["payload"] != body:
                raise KernelError(stale_revision("immutable checked candidate identity has different contents"))
            return ref
        ref = h.records.append_revision(kind, oid, body, f"{kind}.v1")
        h.records.publish_head(ref, "current", "0")
        return ref

    def _candidate(self, ctx, item):
        self._shape(item, ("candidate_ref", "attempt_ref", "baseline_ref", "profile_ref", "checker_receipt_ref"))
        candidate_ref, candidate_row = self._exact(item["candidate_ref"], "candidate_manifest", current=True)
        attempt_ref, attempt_row = self._exact(item["attempt_ref"], "attempt", current=True)
        baseline_ref, baseline_row = self._exact(item["baseline_ref"], "execution_flow_baseline", current=True)
        _, profile_row = self._exact(item["profile_ref"], "execution_flow_comparability", current=True)
        candidate, attempt = candidate_row["payload"], attempt_row["payload"]
        if candidate.get("attempt_ref") != attempt_ref.to_dict() or attempt.get("status") != "completed":
            raise KernelError(invalid_input("candidate must bind this completed attempt exactly"))
        required_material = ("after_snapshot_ref", "change_manifest_ref", "files_digest", "artifact_bindings")
        if any(key not in candidate for key in required_material):
            raise KernelError(invalid_input("candidate root/content binding is missing"))
        try:
            baseline = validate_contract("baseline", baseline_row["payload"])
            profile = validate_contract("comparability", profile_row["payload"])
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input("candidate baseline/profile contract is invalid")) from exc
        self._exact(profile["task_ref"], "task")
        if (profile["baseline_ref"] != dict(item["baseline_ref"])
                or profile["acceptance_ref"] != baseline["acceptance_ref"]
                or ObjectRef.from_dict(profile["task_ref"]) != ObjectRef.from_dict(attempt["task_ref"])):
            raise KernelError(invalid_input("comparability profile is bound to another task/baseline/acceptance"))
        receipt, after, checker_principal = self._checked_root(ctx.scope, item["checker_receipt_ref"], attempt_ref)
        inputs = receipt.get("inputs", {})
        if inputs.get("baseline_ref") != dict(item["baseline_ref"]):
            raise KernelError(invalid_input("checker receipt belongs to another candidate attempt/baseline"))
        if (candidate["after_snapshot_ref"] != inputs.get("after_snapshot_ref")
                or candidate["change_manifest_ref"] != receipt.get("manifest_ref")):
            raise KernelError(invalid_input("candidate root evidence refs differ from checker receipt"))
        if candidate["files_digest"] != after.get("files_digest"):
            raise KernelError(invalid_input("candidate files digest differs from after snapshot"))
        self._validate_artifacts(candidate, after)
        if not isinstance(candidate.get("candidate_digest"), str) or candidate["candidate_digest"] != sha256_digest(self._candidate_material(candidate)):
            raise KernelError(invalid_input("candidate digest is not bound to its root/content material"))
        expected = {
            "environment_digest": sha256_digest(baseline["environment"]),
            "provider_model_digest": sha256_digest({"provider": baseline["provider"], "model": baseline["model"]}),
            "prompt_runbook_digest": sha256_digest({"prompt_digest": baseline["prompt_digest"], "runbook_digest": baseline["runbook_digest"]}),
            "tool_capability_digest": baseline["tool_capability_digest"],
            "input_digest": baseline["fixtures_digest"], "budget_digest": baseline["budget_digest"],
        }
        reasons = [key + " differs from baseline" for key, value in expected.items() if profile[key] != value]
        if any(self._unknown(baseline[key]) for key in ("environment", "provider", "model", "sandbox")):
            reasons.append("baseline contains unknown execution facts")
        checker_version = receipt.get("checker_version")
        if checker_version != CHECKER_VERSION:
            reasons.append("checker version unavailable for reproduction")
        facts = {**{key: profile[key] for key in FACT_FIELDS},
                 "checker_version": checker_version, "checker_principal": checker_principal}
        gate = (checker_version == CHECKER_VERSION and receipt.get("verdict") == "pass" and receipt.get("module_status") == "clean"
                and receipt.get("project_status") == "coherent" and bool(receipt.get("checks"))
                and all(check.get("status") == "pass" for check in receipt["checks"]))
        return {**dict(item), "candidate_digest": candidate["candidate_digest"],
                "after_snapshot_ref": candidate["after_snapshot_ref"],
                "change_manifest_ref": candidate["change_manifest_ref"],
                "files_digest": candidate["files_digest"],
                "artifact_bindings": candidate["artifact_bindings"], "facts": facts,
                "comparable": not reasons, "incomparable_reasons": reasons, "required_gate_passed": gate,
                "checker_verdict": receipt.get("verdict", "unknown")}

    def _save(self, h, kind, oid, body):
        try:
            ObjectRef(self.store.project_id, kind, oid, "validation")
        except (TypeError, ValueError) as exc:
            raise KernelError(invalid_input("candidate object identity is invalid")) from exc
        ref = h.records.append_revision(kind, oid, {"schema_version": SCHEMA, **body}, SCHEMA)
        h.records.publish_head(ref, "current", "0")
        h.outcome.object_refs = (ref,)
        h.outcome.operation_id = oid
        h.audit("execution_flow." + kind, object_refs=[ref.to_dict()])
        return ref

    def compare(self, ctx, payload):
        # Floated to the v1.1 command surface behind the existing execution
        # capability (same policy as attempt.reconcile): the command writes
        # its own comparison record and never ranks, selects, or mutates
        # flow state ("ranking": "not_performed").
        require_scope(self.store, ctx.scope, "attempt.execute")
        self._shape(payload, ("comparison_id", "candidates"))
        if not isinstance(payload["candidates"], list) or not payload["candidates"] or len(payload["candidates"]) > 100:
            raise KernelError(invalid_input("comparison needs between one and one hundred explicit candidates"))

        def write(h):
            candidates = [self._candidate(ctx, item) for item in payload["candidates"]]
            ids = [sha256_digest(item["candidate_ref"]) for item in candidates]
            if len(ids) != len(set(ids)):
                raise KernelError(invalid_input("duplicate candidate reference"))
            groups = {}
            for item in candidates:
                if item["comparable"]:
                    groups.setdefault(sha256_digest(item["facts"]), []).append(item["candidate_ref"])
            differences = []
            for i, left in enumerate(candidates):
                for right in candidates[i + 1:]:
                    fields = [key for key in COMPARISON_FACT_FIELDS if left["facts"][key] != right["facts"][key]]
                    differences.append({"left": left["candidate_ref"], "right": right["candidate_ref"],
                                        "different_fields": fields,
                                        "comparable": not fields and left["comparable"] and right["comparable"]})
            self._save(h, COMPARISON, payload["comparison_id"], {"candidates": candidates,
                       "groups": [{"facts_digest": key, "candidate_refs": refs} for key, refs in sorted(groups.items())],
                       "differences": differences, "ranking": "not_performed"})

        return UnitOfWork(self.store, self._bound(ctx, payload, "execution_flow.compare"), "execution_flow.compare").execute(write)

    def _selected(self, ctx, comparison_raw, candidate_raw):
        _, row = self._exact(comparison_raw, COMPARISON, current=True)
        matches = [item for item in row["payload"]["candidates"] if item["candidate_ref"] == candidate_raw]
        if len(matches) != 1:
            raise KernelError(invalid_input("selected candidate is absent from comparison"))
        selected = self._candidate(ctx, {key: matches[0][key] for key in
                                       ("candidate_ref", "attempt_ref", "baseline_ref", "profile_ref", "checker_receipt_ref")})
        if not selected["required_gate_passed"] or not selected["comparable"]:
            raise KernelError(invalid_input("candidate required gate is not passed or profile is incomparable"))
        return selected

    def _snapshot(self, raw, digest, selected):
        _, row = self._exact(raw, "delivery_snapshot", current=True)
        snap = row["payload"]
        body = snap.get("body", {})
        if snap.get("digest") != digest or sha256_digest(body) != digest:
            raise KernelError(invalid_input("proposal snapshot body digest differs"))
        if (body.get("selected_attempt_ref") != ObjectRef.from_dict(selected["attempt_ref"]).to_dict()
                or body.get("candidate_digest") != selected["candidate_digest"]):
            raise KernelError(invalid_input("proposal snapshot belongs to another candidate/attempt"))
        candidate_ref, candidate_row = self._exact(selected["candidate_ref"], "candidate_manifest", current=True)
        candidate = candidate_row["payload"]
        if sorted(body.get("artifacts", []), key=sha256_digest) != sorted(candidate["artifacts"], key=sha256_digest):
            raise KernelError(invalid_input("proposal snapshot artifacts differ from selected candidate"))
        for raw in body.get("verification_refs", []):
            verification = self.delivery._exact_revision(raw, kind="verification")["payload"]
            if verification.get("candidate_manifest_ref") != candidate_ref.to_dict():
                raise KernelError(invalid_input("proposal snapshot verification belongs to another candidate revision"))
        baseline = self._exact(selected["baseline_ref"], "execution_flow_baseline")[1]["payload"]
        # S0 acceptance and legacy delivery acceptance are distinct contracts.
        # Every delivery acceptance revision must also be a captured S0 source.
        sources = [ObjectRef.from_dict(raw) for raw in baseline["sources"]]
        if not body.get("acceptance_refs") or any(ObjectRef.from_dict(raw) not in sources for raw in body["acceptance_refs"]):
            raise KernelError(invalid_input("delivery acceptance is absent from the independently checked baseline"))
        self.delivery._validate_snapshot_references(body)
        if not self.delivery._snapshot_eligible(snap):
            raise KernelError(stale_revision("proposal delivery snapshot is no longer eligible"))
        problem = self.delivery._evidence_problem(body)
        if problem is not None:
            raise KernelError(problem)
        return snap

    def propose(self, ctx, payload):
        require_scope(self.store, ctx.scope, "execution_flow.propose")
        self._shape(payload, ("proposal_id", "comparison_ref", "candidate_ref", "snapshot_ref", "snapshot_digest",
                              "reason", "residual_risks", "rollback_plan", "reconciliation_plan"))
        for key in ("reason", "residual_risks", "rollback_plan", "reconciliation_plan"):
            self._text(payload[key])

        def write(h):
            selected = self._selected(ctx, payload["comparison_ref"], payload["candidate_ref"])
            self._snapshot(payload["snapshot_ref"], payload["snapshot_digest"], selected)
            self._save(h, PROPOSAL, payload["proposal_id"], {**dict(payload), "selected": selected,
                                                         "status": "proposed", "proposed_by": ctx.scope.principal_id})

        return UnitOfWork(self.store, self._bound(ctx, payload, "execution_flow.propose"), "execution_flow.propose").execute(write)

    def _human(self, ctx):
        require_scope(self.store, ctx.scope, "approval.decide")
        require_scope(self.store, ctx.scope, "delivery.apply")
        if ctx.scope.principal_id not in self.trusted_human_principals:
            raise KernelError(permission_denied("configured trusted human principal required"))

    def _heads(self, ctx, refs):
        expected = {(h.object_ref.object_type, h.object_ref.object_id): h for h in ctx.expected_heads}
        for raw in refs:
            ref = ObjectRef.from_dict(raw)
            head = self.store.get_head(ref.object_type, ref.object_id, "current")
            guard = expected.get((ref.object_type, ref.object_id))
            if (guard is None or guard.pointer_name != "current" or guard.object_ref != ref or not head
                    or head["revision_id"] != ref.revision_id or str(head["head_version"]) != guard.expected_head_version):
                raise KernelError(stale_revision("adoption requires matching expected current heads"))

    def _derived(self, ctx, adoption_id, step, payload):
        return CommandContext(ctx.scope, ctx.command_id, adoption_id + ":" + step,
                              sha256_digest({"step": step, "payload": payload, "scope": _scope_snapshot(ctx.scope)}))

    def adopt(self, ctx, payload):
        self._human(ctx)
        self._shape(payload, ("proposal_ref", "snapshot_ref", "snapshot_digest", "approval_ref"))
        prepared = {}
        adoption_id = "adopt-" + sha256_digest(payload["proposal_ref"])[:24]

        def write(h):
            _, row = self._exact(payload["proposal_ref"], PROPOSAL, current=True)
            proposal = row["payload"]
            self._heads(ctx, [payload["proposal_ref"], payload["snapshot_ref"], payload["approval_ref"]])
            if proposal["snapshot_ref"] != payload["snapshot_ref"] or proposal["snapshot_digest"] != payload["snapshot_digest"]:
                raise KernelError(invalid_input("adoption snapshot differs from reviewed proposal"))
            selected = self._selected(ctx, proposal["comparison_ref"], proposal["candidate_ref"])
            snap = self._snapshot(payload["snapshot_ref"], payload["snapshot_digest"], selected)
            approval_ref, approval_row = self._exact(payload["approval_ref"], "approval", current=True)
            approval = approval_row["payload"]
            if (approval.get("status") != "pending" or approval.get("apply_started") or approval.get("operation_id")
                    or approval.get("snapshot_id") != snap["snapshot_id"] or approval.get("snapshot_digest") != snap["digest"]):
                raise KernelError(invalid_input("adoption needs the pending approval for this snapshot"))
            if self.store.get_head(ADOPTION, adoption_id, "current"):
                raise KernelError(invalid_input("proposal already has an adoption intent; reconcile its original operation"))
            body = {**dict(payload), "adoption_id": adoption_id, "status": "intent", "human_principal": ctx.scope.principal_id,
                    "approval_id": approval_ref.object_id, "delivery_operation_id": None}
            self._save(h, ADOPTION, adoption_id, body)
            prepared.update(body)

        bound = self._bound(ctx, payload, "execution_flow.adopt")
        uow = UnitOfWork(self.store, bound, "execution_flow.adopt")
        receipt = uow.execute(write)
        if receipt.status != "accepted" or not uow.did_commit or not prepared:
            return receipt
        decision = applied = None
        error_type = None
        try:
            decision = self.delivery.decide_approval(self._derived(ctx, adoption_id, "approve", payload), prepared["approval_id"],
                                                    "approved", prepared["snapshot_digest"], is_human=True,
                                                    reason="Adopt exact reviewed proposal " + prepared["proposal_ref"]["revision_id"])
            if decision.status != "rejected":
                self._preapply(ctx, prepared)
                applied = self.delivery.delivery_apply(self._derived(ctx, adoption_id, "apply", payload),
                                                       {"approval_id": prepared["approval_id"], "snapshot_digest": prepared["snapshot_digest"]})
        except Exception as exc:
            error_type = type(exc).__name__
        self._settle_adoption(ctx, adoption_id, prepared, decision, applied, error_type)
        return receipt

    def _preapply(self, ctx, adoption):
        """Recheck S3 facts after approval, before crossing the apply boundary."""
        _, row = self._exact(adoption["proposal_ref"], PROPOSAL, current=True)
        proposal = row["payload"]
        if (proposal["snapshot_ref"] != adoption["snapshot_ref"]
                or proposal["snapshot_digest"] != adoption["snapshot_digest"]):
            raise KernelError(stale_revision("reviewed proposal changed before delivery apply"))
        selected = self._selected(ctx, proposal["comparison_ref"], proposal["candidate_ref"])
        snap = self._snapshot(adoption["snapshot_ref"], adoption["snapshot_digest"], selected)
        approval, _ = self.delivery._head_payload("approval", adoption["approval_id"])
        if (not approval or approval.get("status") != "approved" or approval.get("apply_started")
                or approval.get("operation_id") or approval.get("decided_by") != ctx.scope.principal_id
                or not approval.get("decided_human") or approval.get("snapshot_id") != snap["snapshot_id"]
                or approval.get("snapshot_digest") != snap["digest"]):
            raise KernelError(stale_revision("trusted approval changed before delivery apply"))

    def _settle_adoption(self, ctx, aid, body, decision, applied, error_type=None):
        opid = applied.operation_id if applied else None
        if not opid:
            approval, _ = self.delivery._head_payload("approval", body["approval_id"])
            opid = (approval or {}).get("operation_id")
        operation, _ = self.delivery._head_payload("delivery", opid) if opid else (None, None)
        settled = {**body, "status": (operation or {}).get("status", "unknown" if error_type else "blocked"), "delivery_operation_id": opid,
                   "approval_receipt": decision.to_dict() if decision else None,
                   "apply_receipt": applied.to_dict() if applied else None, "error_type": error_type}

        def write(h):
            head = self.store.get_head(ADOPTION, aid, "current")
            ref = h.records.append_revision(ADOPTION, aid, {"schema_version": SCHEMA, **settled}, SCHEMA)
            h.records.publish_head(ref, "current", str(head["head_version"]))
            h.outcome.object_refs = (ref,)
            h.audit("execution_flow.adoption_observed", {"status": settled["status"], "delivery_operation_id": opid})

        return UnitOfWork(self.store, self._derived(ctx, aid, "settle", settled), "execution_flow.adopt.settle").execute(write)

    def reconcile(self, ctx, payload):
        self._human(ctx)
        self._shape(payload, ("adoption_ref",))
        bound = self._bound(ctx, payload, "execution_flow.adopt.reconcile")
        replay = UnitOfWork(self.store, bound, "execution_flow.adopt.reconcile")._check_idempotency()
        if replay is not None:
            return replay
        ref, row = self._exact(payload["adoption_ref"], ADOPTION, current=True)
        body = row["payload"]
        if body["human_principal"] != ctx.scope.principal_id:
            raise KernelError(permission_denied("adoption reconciliation requires the original trusted human"))
        approval, _ = self.delivery._head_payload("approval", body["approval_id"])
        opid = body.get("delivery_operation_id") or (approval or {}).get("operation_id")
        if not opid:
            raise KernelError(invalid_input("adoption has no delivery operation; no external action was replayed"))
        operation, _ = self.delivery._head_payload("delivery", opid)
        if not operation or operation.get("approval_id") != body["approval_id"] or operation.get("digest") != body["snapshot_digest"]:
            raise KernelError(invalid_input("adoption delivery operation identity differs"))
        observation_key = sha256_digest({"key": ctx.idempotency_key, "input": bound.input_hash})[:16]
        result = self.delivery.delivery_reconcile(self._derived(ctx, ref.object_id, "observe-" + observation_key, payload), opid)

        def write(h):
            operation, head = self.delivery._head_payload("delivery", opid)
            h.outcome.object_refs = (ObjectRef(self.store.project_id, "delivery", opid, head["revision_id"]),)
            h.outcome.operation_id = opid
            h.audit("execution_flow.adoption_reconciled", {"status": operation["status"], "receipt": result.to_dict()})

        return UnitOfWork(self.store, bound, "execution_flow.adopt.reconcile").execute(write)
