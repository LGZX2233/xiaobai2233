"""Opt-in independent checks bound to actual execution-root snapshots.

Only trusted checker principals may publish results. Trust separation and OS
isolation remain the host's responsibility; no payload command is executed here.
"""

from __future__ import annotations

from collections.abc import Mapping

from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import CommandContext
from ...contracts.errors import KernelError, invalid_input, permission_denied, stale_revision
from ...data.store.uow import UnitOfWork
from ...domain.flow import attempt_is_terminal
from ..attempt.integration_inputs import assert_integration_inputs_current
from ..security import require_scope
from .checker_analysis import CHECKER_SCHEMA, CHECKER_VERSION, build_results
from .contracts import exact_refs, validate_contract
from .root_snapshot import snapshot_root
from .service import ExecutionFlowContractService

SNAPSHOT_TYPE = "execution_flow_root_snapshot"
RECEIPT_TYPE = "execution_flow_checker_receipt"


class ExecutionFlowCheckerService:
    def __init__(self, store, *, trusted_checker_principals=(), max_files=10000, max_bytes=64 * 1024 * 1024):
        self.store = store
        self.trusted_checker_principals = frozenset(trusted_checker_principals)
        if max_files < 1 or max_bytes < 1:
            raise ValueError("snapshot limits must be positive")
        self.max_files, self.max_bytes = max_files, max_bytes

    def _authorize(self, scope, capability):
        require_scope(self.store, scope, capability)
        if scope.principal_id not in self.trusted_checker_principals:
            raise KernelError(permission_denied("trusted independent checker principal required"))

    def _exact(self, raw, object_type=None):
        if not isinstance(raw, Mapping) or set(raw) != {"project_id", "object_type", "object_id", "revision_id", "digest"}:
            raise KernelError(invalid_input("checker inputs require exact references with digest"))
        if raw["project_id"] != self.store.project_id or (object_type and raw["object_type"] != object_type):
            raise KernelError(invalid_input("checker reference has wrong project/type"))
        ref = ObjectRef.from_dict(raw)
        row = self.store.get_revision(ref)
        if row is None or row["digest"] != raw["digest"] or sha256_digest(row["payload"]) != row["digest"]:
            raise KernelError(invalid_input("checker exact reference missing or digest differs"))
        return ref, row

    def _raw(self, ref):
        return {**ref.to_dict(), "digest": self.store.get_revision(ref)["digest"]}

    def _bound_context(self, ctx, payload, command):
        return CommandContext(ctx.scope, ctx.command_id, ctx.idempotency_key,
                              sha256_digest({"command": command, "payload": payload, "mode": ctx.scope.mode}),
                              ctx.expected_heads)

    def _snapshot(self, root_ref):
        _, row = self._exact(root_ref, "execution_root")
        value = snapshot_root(row["payload"]["path"], max_files=self.max_files, max_bytes=self.max_bytes)
        return {"schema_version": CHECKER_SCHEMA, "execution_root_ref": dict(root_ref), **value}

    def has_before_snapshot(self, raw_root, *, after_seq=0) -> bool:
        """Read the existing checker capture prerequisite without scanning files."""
        root, row = self._exact(raw_root, "execution_root")
        if not self.trusted_checker_principals:
            return False
        slots = ",".join("?" for _ in self.trusted_checker_principals)
        snapshot = self.store.conn.execute(
            "SELECT 1 FROM entity_head h JOIN revision r ON r.project_id=h.project_id "
            "AND r.type=h.type AND r.object_id=h.object_id AND r.revision_id=h.revision_id "
            "WHERE h.project_id=? AND h.type=? AND h.pointer_name='current' AND r.payload_schema=? "
            f"AND r.principal_id IN ({slots}) AND r.commit_seq>? "
            "AND json_extract(r.payload_json, '$.execution_root_ref.project_id')=? "
            "AND json_extract(r.payload_json, '$.execution_root_ref.object_type')=? "
            "AND json_extract(r.payload_json, '$.execution_root_ref.object_id')=? "
            "AND json_extract(r.payload_json, '$.execution_root_ref.revision_id')=? "
            "AND json_extract(r.payload_json, '$.execution_root_ref.digest')=? LIMIT 1",
            (root.project_id, SNAPSHOT_TYPE, CHECKER_SCHEMA, *self.trusted_checker_principals, after_seq,
             root.project_id, root.object_type, root.object_id, root.revision_id, row["digest"]),
        ).fetchone()
        return snapshot is not None

    @staticmethod
    def _payload(payload, required, optional=()):
        if not isinstance(payload, Mapping) or not set(required) <= payload.keys() or set(payload) - set(required) - set(optional):
            raise KernelError(invalid_input("invalid checker command shape"))
        for key in ("snapshot_id", "check_id"):
            if key in payload and (not isinstance(payload[key], str) or not payload[key] or len(payload[key]) > 128):
                raise KernelError(invalid_input("checker identity must be a nonempty bounded string"))

    def capture_root(self, ctx, payload):
        # Floated to the v1.1 command surface as execution_flow.capture_root
        # behind the existing verification.review capability (the independent
        # checker re-examines execution results, like verification.run). The
        # real trust gate stays the constructor-level trusted_checker_principals
        # whitelist plus the non-executor separation enforced in _inputs.
        self._authorize(ctx.scope, "verification.review")
        self._payload(payload, ("snapshot_id", "execution_root_ref"))

        def write(h):
            body = self._snapshot(payload["execution_root_ref"])
            ref = h.records.append_revision(SNAPSHOT_TYPE, payload["snapshot_id"], body, CHECKER_SCHEMA)
            h.records.publish_head(ref, "current", "0")
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = payload["snapshot_id"]
            h.audit("execution_flow.root_snapshotted", {"files_digest": body["files_digest"]}, object_refs=[ref.to_dict()])

        bound = self._bound_context(ctx, payload, "execution_flow.capture_root")
        return UnitOfWork(self.store, bound, "execution_flow.capture_root").execute(write)

    def publish_input(self, ctx, object_id, body, *, expected_head_version="0"):
        """Publish reviewed architecture input through a trusted checker host.

        This host API does not turn an unreviewed repository candidate into an
        accepted mapping. The configured independent checker explicitly owns
        the review, while check() still verifies exact baseline coverage.
        """
        self._authorize(ctx.scope, "verification.review")
        self._payload({"check_id": object_id}, ("check_id",))
        required = {"modules", "requirements", "sync_status"}
        optional = {"candidate", "unknowns", "source_files", "explicit_mapping_digest"}
        if (not isinstance(body, dict) or not required <= body.keys() or set(body) - required - optional
                or body.get("candidate") is True or not isinstance(body["sync_status"], str)
                or body["sync_status"] not in {"complete", "incomplete", "unknown"}
                or not isinstance(body["modules"], list) or not body["modules"]
                or not isinstance(body["requirements"], list)):
            raise KernelError(invalid_input("reviewed architecture input requires modules, requirements and explicit sync status"))
        from .architecture_input import _validate_mapping

        try:
            module_ids = [item["module_id"] for item in body["modules"]]
            if len(module_ids) != len(set(module_ids)) or any(not isinstance(mid, str) or not mid for mid in module_ids):
                raise ValueError("duplicate or missing module identities")
            mappings, requirements = _validate_mapping({"modules": {item["module_id"]: {key: item[key] for key in ("python_prefix", "metadata_path")} for item in body["modules"]},
                                                       "requirements": body["requirements"]}, module_ids)
            if body["sync_status"] == "complete" and (
                any(not entry["python_prefix"] or not entry["metadata_path"] for entry in mappings.values())
                or not set(module_ids) <= {entry["module_id"] for entry in requirements}
            ):
                raise ValueError("complete architecture input requires explicit module and requirement mappings")
            sha256_digest(body)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input(f"invalid architecture mapping: {exc}")) from exc

        def write(h):
            for raw in exact_refs(body):
                self._exact(raw)
            ref = h.records.append_revision("execution_flow_architecture_input", object_id, body, CHECKER_SCHEMA)
            h.records.publish_head(ref, "current", expected_head_version)
            h.outcome.object_refs, h.outcome.operation_id = (ref,), object_id
            h.audit("execution_flow.architecture_published", object_refs=[ref.to_dict()])

        request = {"object_id": object_id, "body": body, "expected_head_version": expected_head_version}
        return UnitOfWork(self.store, self._bound_context(ctx, request, "execution_flow.architecture.publish"),
                          "execution_flow.architecture.publish").execute(write)

    def _inputs(self, scope, payload):
        attempt_ref, attempt_row = self._exact(payload["attempt_ref"], "attempt")
        attempt = attempt_row["payload"]
        head = self.store.get_head("attempt", attempt_ref.object_id, "current")
        if not head or head["revision_id"] != attempt_ref.revision_id or not attempt_is_terminal(attempt.get("status")):
            raise KernelError(stale_revision("checker needs the current terminal attempt"))
        history = self.store.revision_payloads("attempt", attempt_ref.object_id)
        original = history[0]
        execution_principal = original["payload"].get("dispatch_principal_id")
        if not execution_principal or scope.principal_id == execution_principal:
            raise KernelError(permission_denied("attempt executor cannot self-certify checks"))
        identity = {"attempt_id", "execution_root_ref", "task_ref", "packet_ref", "strategy_id", "provider_id", "epoch", "mode", "execution_scope", "provider_capabilities", "provider_capability_attestation"} | {key for key in original["payload"] if key.startswith("dispatch_")}
        if "integration_inputs_ref" in original["payload"] or "integration_inputs_ref" in attempt:
            identity.add("integration_inputs_ref")
        identity.update(field for field in ("retry_of_attempt_ref", "retry_ref") if field in original["payload"] or field in attempt)
        for key in identity:
            if key not in attempt or attempt[key] != original["payload"].get(key):
                raise KernelError(invalid_input("attempt immutable binding changed"))
        integration_inputs = assert_integration_inputs_current(self.store, attempt)
        baseline_ref, baseline_row = self._exact(payload["baseline_ref"], "execution_flow_baseline")
        if ObjectRef.from_dict(attempt["dispatch_baseline_ref"]) != baseline_ref:
            raise KernelError(invalid_input("attempt belongs to another baseline"))
        baseline = validate_contract("baseline", baseline_row["payload"])
        baseline_head = self.store.get_head(baseline_ref.object_type, baseline_ref.object_id, "current")
        if not baseline_head or baseline_head["revision_id"] != baseline_ref.revision_id:
            raise KernelError(stale_revision("checker baseline superseded"))
        for watermark in baseline["watermarks"]:
            raw = watermark["ref"]
            self._exact(raw)
            if ObjectRef.from_dict(raw) == ObjectRef.from_dict(attempt["task_ref"]):
                contracts = ExecutionFlowContractService(self.store)
                if contracts.task_has_packet(raw):
                    contracts.assert_task_phase_lineage(
                        raw, watermark["pointer"], packet_ref=attempt["packet_ref"],
                        head_version=watermark["head_version"],
                    )
                    continue
                baseline_task = self._exact(raw, "task")[1]
                decisive = {key: value for key, value in baseline_task["payload"].items() if key != "phase"}
                task_head = self.store.get_head("task", raw["object_id"], watermark["pointer"])
                if not task_head:
                    raise KernelError(stale_revision("checker task disappeared"))
                revisions = self.store.revision_payloads("task", raw["object_id"])
                for task_row in revisions:
                    if task_row["commit_seq"] < baseline_task["commit_seq"]:
                        continue
                    if ({key: value for key, value in task_row["payload"].items() if key != "phase"} != decisive
                        or task_row["payload"].get("phase") not in {"dispatch_ready", "executing", "verifying", "delivery_ready", "approval_pending", "delivering", "closed"}):
                        raise KernelError(stale_revision("checker decisive task fields drifted"))
                continue  # Only known lifecycle phases may differ from the launch baseline.
            current = self.store.get_head(raw["object_type"], raw["object_id"], watermark["pointer"])
            if not current or current["revision_id"] != raw["revision_id"] or str(current["head_version"]) != watermark["head_version"]:
                raise KernelError(stale_revision("checker baseline source drifted"))
        _, before_row = self._exact(payload["before_snapshot_ref"], SNAPSHOT_TYPE)
        if before_row["principal_id"] not in self.trusted_checker_principals:
            raise KernelError(permission_denied("baseline snapshot lacks trusted capture principal"))
        root_ref = ObjectRef.from_dict(attempt["execution_root_ref"])
        root_raw = self._raw(root_ref)
        if before_row["payload"]["execution_root_ref"] != root_raw or before_row["commit_seq"] >= original["commit_seq"]:
            raise KernelError(invalid_input("before snapshot must precede this attempt on its actual root"))
        if integration_inputs is not None and before_row["commit_seq"] <= integration_inputs["commit_seq"]:
            raise KernelError(invalid_input("integration before snapshot must follow its ready input manifest"))
        branch_ref, branch_row = self._exact(attempt["dispatch_branch_ref"], "execution_flow_dispatch_branch")
        branch_head = self.store.get_head(branch_ref.object_type, branch_ref.object_id, "current")
        if not branch_head:
            raise KernelError(invalid_input("bound dispatch branch is missing"))
        current_branch = ObjectRef(self.store.project_id, branch_ref.object_type, branch_ref.object_id, branch_head["revision_id"])
        branch = self.store.get_revision(current_branch)["payload"]
        if any(branch.get(key) != branch_row["payload"].get(key) for key in ("branch_id", "batch_id", "scope", "baseline_ref", "owner_principal")):
            raise KernelError(invalid_input("bound dispatch branch identity changed"))
        # Acknowledgement/observation fills the original destination binding
        # with attempt and provider-handle observations. Those are lifecycle
        # facts, not a change of trusted host identity. Comparing the entire
        # dict rejected every normally acknowledged real-host branch.
        binding = branch.get("binding") or {}
        original_binding = branch_row["payload"].get("binding") or {}
        if any(binding.get(key) != original_binding.get(key) for key in ("host_id", "provider_id", "session_id")):
            raise KernelError(invalid_input("bound dispatch host identity changed"))
        intent = branch.get("attempt_intent_ref", {})
        original_ref = ObjectRef(self.store.project_id, "attempt", attempt_ref.object_id, original["revision_id"])
        original_row = self.store.get_revision(original_ref)
        branch_task_ref = branch["task_form_ref"]
        if branch_task_ref["object_type"] == "execution_flow_branch_task_form":
            from .task_form import BranchTaskFormService

            branch_form = BranchTaskFormService(self.store).validated_exact_payload(
                branch_task_ref, require_current=False
            )
            branch_task_ref = branch_form["task_ref"]
        if (
            branch.get("branch_id") != attempt.get("dispatch_branch_id")
            or branch.get("batch_id") != attempt.get("dispatch_batch_id")
            or branch.get("owner_principal") != execution_principal
            or intent != self._raw(original_ref)
            or branch_ref.object_id != attempt.get("dispatch_branch_id")
            or original_row["principal_id"] != execution_principal
            or attempt.get("dispatch_scope_digest") != sha256_digest(branch["scope"])
            or attempt.get("dispatch_effective_scope_digest") != sha256_digest(attempt.get("dispatch_effective_scope"))
            or attempt.get("dispatch_session_id") != branch.get("binding", {}).get("session_id")
            or attempt.get("provider_id") != branch.get("binding", {}).get("provider_id")
            or ObjectRef.from_dict(branch["baseline_ref"]) != baseline_ref
            or ObjectRef.from_dict(branch_task_ref) != ObjectRef.from_dict(attempt["task_ref"])
            or ObjectRef.from_dict(branch["design_packet_ref"]) != ObjectRef.from_dict(attempt["packet_ref"])
        ):
            raise KernelError(invalid_input("checker attempt/branch atomic binding differs"))
        self._exact(intent, "attempt")
        self._exact(attempt["dispatch_network_policy_ref"])
        handle = attempt.get("execution_handle")
        original_handle = next((row["payload"].get("execution_handle") for row in history if row["payload"].get("execution_handle")), None)
        if handle != original_handle or (handle and any(handle.get(key) != value for key, value in (("attempt_id", attempt_ref.object_id), ("provider_id", attempt["provider_id"]), ("epoch", attempt["epoch"])))):
            raise KernelError(invalid_input("checker durable provider handle identity differs"))
        observed_attempt = binding.get("attempt_ref")
        if observed_attempt is not None:
            observed_ref, _ = self._exact(observed_attempt, "attempt")
            if (observed_ref.object_id != attempt_ref.object_id
                    or binding.get("attempt_epoch") != attempt["epoch"]
                    or ObjectRef.from_dict(binding.get("execution_root_ref", {})) != root_ref
                    or binding.get("execution_handle_id") != (handle or {}).get("execution_handle_id")):
                raise KernelError(invalid_input("checker observed branch attempt/handle binding differs"))
        _, architecture_row = self._exact(payload["architecture_ref"], "execution_flow_architecture_input")
        if architecture_row["principal_id"] not in self.trusted_checker_principals:
            raise KernelError(permission_denied("architecture inputs must be published by trusted checker"))
        for raw in exact_refs(architecture_row["payload"]):
            self._exact(raw)
        return {"attempt_ref": dict(payload["attempt_ref"]), "baseline_ref": dict(payload["baseline_ref"]),
                "before_snapshot_ref": dict(payload["before_snapshot_ref"]), "architecture_ref": dict(payload["architecture_ref"]),
                "module_refs": baseline["module_refs"], "acceptance_ref": baseline["acceptance_ref"],
                "evidence_refs": list(payload.get("evidence_refs", []))}, root_raw

    def _results(self, inputs, after):
        _, before = self._exact(inputs["before_snapshot_ref"], SNAPSHOT_TYPE)
        modules = [validate_contract("module", self._exact(raw, "execution_flow_module")[1]["payload"]) for raw in inputs["module_refs"]]
        acceptance = validate_contract("acceptance", self._exact(inputs["acceptance_ref"], "execution_flow_acceptance")[1]["payload"])
        architecture = self._exact(inputs["architecture_ref"], "execution_flow_architecture_input")[1]["payload"]
        attempt = self._exact(inputs["attempt_ref"], "attempt")[1]["payload"]
        module_ids = {m["module_id"] for m in modules}
        item_ids = {item["item_id"] for item in acceptance["items"]}
        mappings = architecture.get("requirements", [])
        valid_mapping = bool(mappings)
        covered = set()
        mapped_items = set()
        for mapping in mappings:
            if not isinstance(mapping, Mapping):
                raise KernelError(invalid_input("requirement mapping must be an object"))
            self._exact(mapping.get("requirement_ref"), "requirement")
            task_ref, _ = self._exact(mapping.get("task_ref"), "task")
            mid = mapping.get("module_id")
            module = next((m for m in modules if m["module_id"] == mid), {})
            valid_mapping &= (
                mid in module_ids
                and bool(mapping.get("interfaces")) and set(mapping.get("interfaces", [])) <= set(module.get("public_interfaces", []))
                and bool(mapping.get("acceptance_item_ids")) and set(mapping.get("acceptance_item_ids", [])) <= item_ids
                and task_ref == ObjectRef.from_dict(attempt["task_ref"])
            )
            covered.add(mid)
            mapped_items.update(mapping.get("acceptance_item_ids", []))
        valid_mapping &= covered == module_ids
        valid_mapping &= {item["item_id"] for item in acceptance["items"] if item["required"]} <= mapped_items
        required = [dict(item, check_id=item["item_id"]) for item in acceptance["items"] if item["required"]]
        required.extend(item for module in modules for item in module["required_checks"])
        evidence = []
        for raw in inputs["evidence_refs"]:
            _, row = self._exact(raw, "execution_flow_check_evidence")
            value = row["payload"]
            if row["principal_id"] not in self.trusted_checker_principals:
                raise KernelError(permission_denied("untrusted behavior evidence principal"))
            if value.get("attempt_ref") != inputs["attempt_ref"] or value.get("files_digest") != after["files_digest"]:
                raise KernelError(invalid_input("check evidence belongs to another attempt/root snapshot"))
            evidence.append((raw, value))
        checks = []
        for item in required:
            candidates = [(raw, value) for raw, value in evidence if value.get("check_id") == item["check_id"]]
            check = {"check_id": item["check_id"], "status": "not_run", "reason": "required independent evidence missing", "evidence_refs": []}
            if len(candidates) == 1:
                raw, value = candidates[0]
                valid = (
                    value.get("checker_ref") == item["checker_ref"] and value.get("checker_version") == item["checker_version"]
                    and isinstance(value.get("command"), list) and bool(value["command"])
                    and isinstance(value.get("raw_result"), str) and bool(value["raw_result"])
                    and set(item.get("required_evidence", [])) <= set(value.get("evidence", {}))
                    and value.get("evidence_mode") == attempt.get("mode")
                )
                if valid:
                    status = value.get("status")
                    if status not in {"pass", "fail", "unknown", "not_run"}:
                        status = "unknown"
                    if status == "pass" and value.get("exit_code") != 0:
                        status = "unknown"
                    check = {"check_id": item["check_id"], "status": status,
                             "reason": value.get("gap_reason", "trusted recorded command result"), "evidence_refs": [raw],
                             "command": value["command"], "raw_result": value["raw_result"]}
                else:
                    check["status"], check["reason"] = "unknown", "incomplete checker/version/command/result/evidence binding"
            elif len(candidates) > 1:
                check["status"], check["reason"] = "unknown", "conflicting independent evidence"
            checks.append(check)
        if not required:
            checks.append({"check_id": "acceptance", "status": "not_run", "reason": "zero required checks", "evidence_refs": []})
        return build_results(before["payload"], after, modules, architecture, valid_mapping, checks, architecture.get("sync_status"))

    def check(self, ctx, payload):
        # Floated to the v1.1 command surface as execution_flow.check behind
        # the existing verification.review capability; see capture_root above.
        self._authorize(ctx.scope, "verification.review")
        self._payload(payload, ("check_id", "attempt_ref", "before_snapshot_ref", "baseline_ref", "architecture_ref"), ("evidence_refs",))

        def write(h):
            inputs, root_raw = self._inputs(ctx.scope, payload)
            after = self._snapshot(root_raw)
            results = self._results(inputs, after)
            if self._snapshot(root_raw) != after:
                raise KernelError(stale_revision("actual root drifted before checker commit"))
            aid = payload["check_id"]
            after_ref = h.records.append_revision(SNAPSHOT_TYPE, aid + ":after", after, CHECKER_SCHEMA)
            h.records.publish_head(after_ref, "current", "0")
            inputs["after_snapshot_ref"] = self._raw(after_ref)
            refs = []
            for kind, field in (("execution_flow_change_manifest", "manifest"), ("execution_flow_architecture_snapshot", "architecture"), ("execution_flow_module_impact", "impact")):
                body = {"schema_version": CHECKER_SCHEMA, "checker_version": CHECKER_VERSION, "inputs": inputs, **results[field]}
                ref = h.records.append_revision(kind, aid, body, CHECKER_SCHEMA)
                h.records.publish_head(ref, "current", "0")
                refs.append(ref)
            receipt = {"schema_version": CHECKER_SCHEMA, "checker_version": CHECKER_VERSION, "inputs": inputs,
                       "manifest_ref": self._raw(refs[0]), "architecture_snapshot_ref": self._raw(refs[1]), "impact_ref": self._raw(refs[2]),
                       **{key: results[key] for key in ("verdict", "module_status", "project_status", "checks", "issues", "coverage")},
                       "result_digest": sha256_digest(results)}
            ref = h.records.append_revision(RECEIPT_TYPE, aid, receipt, CHECKER_SCHEMA)
            h.records.publish_head(ref, "current", "0")
            h.outcome.object_refs = (*refs, ref)
            h.outcome.operation_id = aid
            h.audit("execution_flow.independent_checked", {"verdict": results["verdict"], "checker_version": CHECKER_VERSION}, object_refs=[r.to_dict() for r in h.outcome.object_refs])

        bound = self._bound_context(ctx, payload, "execution_flow.check")
        return UnitOfWork(self.store, bound, "execution_flow.check").execute(write)

    def read(self, scope, ref):
        require_scope(self.store, scope, "project.read")
        if isinstance(ref, ObjectRef):
            ref = self._raw(ref)
        object_ref, row = self._exact(ref)
        if row["payload_schema"] != CHECKER_SCHEMA:
            raise KernelError(invalid_input("not an execution-flow checker record"))
        return {"object_ref": object_ref.to_dict(), **row}

    def reproduce(self, scope, receipt_ref):
        require_scope(self.store, scope, "project.read")
        if isinstance(receipt_ref, ObjectRef):
            receipt_ref = self._raw(receipt_ref)
        _, row = self._exact(receipt_ref, RECEIPT_TYPE)
        receipt = row["payload"]
        if receipt["checker_version"] != CHECKER_VERSION:
            raise KernelError(invalid_input("checker version unavailable for reproduction"))
        after = self._exact(receipt["inputs"]["after_snapshot_ref"], SNAPSHOT_TYPE)[1]["payload"]
        results = self._results(receipt["inputs"], after)
        digest = sha256_digest(results)
        return {"checker_version": CHECKER_VERSION, "result_digest": digest,
                "matches": digest == receipt["result_digest"], "verdict": results["verdict"]}
