"""Versioned, immutable branch task forms used by additive protocol 1.1."""

from __future__ import annotations

import json
from collections.abc import Mapping
from functools import lru_cache
from typing import Any

from jsonschema import Draft202012Validator, ValidationError

from ...contracts import ObjectRef
from ...contracts.dto import CommandContext, ExpectedHead, ResolvedScope
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    invalid_input,
    reference_not_found,
    scope_mismatch,
    stale_revision,
)
from ...contracts.resources import contracts_root
from ...data.store.uow import UnitOfWork
from ...domain.attempt.scope_boundary import _covers, _patterns, _relative
from ...mode_policy import ModePolicy
from ..security import require_scope
from ..work_dispatch_basis import require_work_dispatch_basis
from .contracts import validate_contract
from .service import ExecutionFlowContractService

FORM_SCHEMA_VERSION = "branch_task_form.v1.0.0"
FORM_BATCH_SCHEMA_VERSION = "branch_task_form.v1.0.0.batch_coverage"
FORM_OBJECT_TYPE = "execution_flow_branch_task_form"
REQUIRED_PROVENANCE_FIELDS = frozenset({
    "task_ref", "design_packet_ref", "baseline_ref", "acceptance_ref", "module_refs", "source_refs",
    "requirement_mapping", "branch.goal", "branch.in_scope", "branch.out_of_scope", "branch.owner_principal",
    "scope.paths", "scope.capabilities", "execution_contract.strategy_id", "execution_contract.budget_ref",
    "execution_contract.execution_root_ref", "execution_contract.packet_scope", "execution_contract.outputs",
    "execution_contract.stop_conditions", "execution_contract.failure_return",
})


@lru_cache(maxsize=1)
def _schema() -> dict[str, Any]:
    path = contracts_root() / "v1_1" / "branch-task-form.schema.json"
    return json.loads(path.read_text(encoding="utf-8"))


def validate_branch_task_form(payload: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        raise ValueError("branch task form must be an object")
    body = json.loads(json.dumps(dict(payload), ensure_ascii=False, allow_nan=False))
    Draft202012Validator(_schema()).validate(body)
    return body


def _ref_key(raw: Mapping[str, Any]) -> tuple[str, str, str, str, str]:
    return tuple(raw[field] for field in ("project_id", "object_type", "object_id", "revision_id", "digest"))


def _reference_tuple(raw: Mapping[str, Any]) -> tuple[str, str, str, str]:
    return tuple(raw[field] for field in ("project_id", "object_type", "object_id", "revision_id"))


def _walk_exact_refs(value: Any):
    if isinstance(value, dict):
        if {"project_id", "object_type", "object_id", "revision_id", "digest"} <= value.keys():
            yield value
        else:
            for child in value.values():
                yield from _walk_exact_refs(child)
    elif isinstance(value, list):
        for child in value:
            yield from _walk_exact_refs(child)


class BranchTaskFormService:
    def __init__(self, store, *, branch_form_guard=None, batch_acceptance=False):
        self.store = store
        self.contracts = ExecutionFlowContractService(store)
        self.branch_form_guard = branch_form_guard
        self.batch_acceptance = batch_acceptance

    def _exact(self, raw: Mapping[str, Any], expected_type: str | None = None):
        try:
            ref = ObjectRef.from_dict(raw)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input("invalid branch task form reference")) from exc
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("branch task form reference belongs to another project"))
        if expected_type is not None and ref.object_type != expected_type:
            raise KernelError(invalid_input(f"expected {expected_type} reference"))
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(reference_not_found("branch task form exact reference does not exist"))
        if raw.get("digest") != row["digest"]:
            raise KernelError(artifact_digest_mismatch("branch task form reference digest differs from the stored revision"))
        return ref, row

    def _head_expected(self, ctx: CommandContext, form_id: str) -> ExpectedHead:
        matches = [
            item
            for item in ctx.expected_heads
            if item.object_ref.project_id == self.store.project_id
            and item.object_ref.object_type == FORM_OBJECT_TYPE
            and item.object_ref.object_id == form_id
            and item.pointer_name == "current"
        ]
        if len(matches) != 1:
            raise KernelError(invalid_input("one expected current form head is required"))
        return matches[0]

    def _validate_body(self, payload: Mapping[str, Any], *, actor: str | None = None, require_current: bool,
                       allow_task_phase_lineage: bool = False, batch_acceptance: bool = False):
        try:
            body = validate_branch_task_form(payload)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            detail = exc.message if isinstance(exc, ValidationError) else str(exc)
            raise KernelError(invalid_input(f"invalid branch task form: {detail}")) from exc
        if actor is not None and body["created_by"] != actor:
            raise KernelError(invalid_input("created_by must match the authenticated form owner"))

        refs: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}
        for raw in _walk_exact_refs(body):
            normalized, row = self._exact(raw)
            refs[_ref_key(raw)] = {"ref": normalized, "row": row}

        for field, expected in (
            ("task_ref", "task"),
            ("design_packet_ref", "execution_packet"),
            ("baseline_ref", "execution_flow_baseline"),
            ("acceptance_ref", "execution_flow_acceptance"),
        ):
            if body[field]["object_type"] != expected:
                raise KernelError(invalid_input(f"{field} must reference {expected}"))
        if any(raw["object_type"] != "execution_flow_module" for raw in body["module_refs"]):
            raise KernelError(invalid_input("module_refs must reference execution_flow_module records"))

        baseline_ref = ObjectRef.from_dict(body["baseline_ref"])
        baseline_payload = refs[_ref_key(body["baseline_ref"])]["row"]["payload"]
        try:
            baseline = validate_contract("baseline", baseline_payload)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input("pinned baseline is invalid")) from exc
        if require_current:
            allow_task_phase_lineage = allow_task_phase_lineage or self.contracts.task_has_packet(body["task_ref"])
            self.contracts.assert_baseline_current(
                baseline_ref, lifecycle_task_ref=ObjectRef.from_dict(body["task_ref"]) if allow_task_phase_lineage else None,
                lifecycle_packet_ref=body["design_packet_ref"],
            )

        acceptance_ref = body["acceptance_ref"]
        if _ref_key(acceptance_ref) != _ref_key(baseline["acceptance_ref"]):
            raise KernelError(stale_revision("form acceptance_ref differs from its pinned baseline"))
        if [_ref_key(item) for item in body["module_refs"]] != [
            _ref_key(item) for item in baseline["module_refs"]
        ]:
            raise KernelError(stale_revision("form module_refs differ from its pinned baseline"))

        packet = refs[_ref_key(body["design_packet_ref"])]["row"]["payload"]
        task_ref = body["task_ref"]
        if not isinstance(packet, Mapping) or not isinstance(packet.get("task_ref"), Mapping):
            raise KernelError(invalid_input("design packet does not identify its task"))
        if _reference_tuple(packet["task_ref"]) != _reference_tuple(task_ref):
            raise KernelError(stale_revision("design packet belongs to a different task revision"))
        execution = body["execution_contract"]
        try:
            ModePolicy.parse(packet.get("mode"))
        except ValueError as exc:
            raise KernelError(invalid_input("design packet requires an active explicit mode")) from exc
        if packet.get("revoked"):
            raise KernelError(invalid_input("design packet requires an active explicit mode"))
        strategies = packet.get("strategies")
        if not isinstance(strategies, list) or not all(isinstance(item, Mapping) for item in strategies):
            raise KernelError(invalid_input("design packet requires explicit strategies"))
        selected = [item for item in strategies if item.get("strategy_id") == execution["strategy_id"]]
        if len(selected) != 1:
            raise KernelError(invalid_input("execution strategy must identify one packet strategy"))
        inherited_scope = execution["packet_scope"]
        packet_scope = packet.get("scope")
        if not isinstance(packet_scope, Mapping):
            raise KernelError(invalid_input("design packet requires execution scope"))
        for field in ("execution_root_ref", "network_policy_ref"):
            expected_type = "execution_root" if field == "execution_root_ref" else "network_policy"
            self._exact(inherited_scope[field], expected_type)
            if not isinstance(packet_scope.get(field), Mapping) or _reference_tuple(inherited_scope[field]) != _reference_tuple(packet_scope[field]):
                raise KernelError(stale_revision("inherited packet scope reference differs from packet"))
        for field in ("read_paths", "write_paths", "required_sandbox_level"):
            if inherited_scope[field] != packet_scope.get(field):
                raise KernelError(stale_revision("inherited packet scope differs from packet"))
        self._exact(execution["budget_ref"], "budget")
        budget_ref = selected[0].get("budget_ref", packet.get("budget_ref"))
        if not isinstance(budget_ref, Mapping) or _reference_tuple(execution["budget_ref"]) != _reference_tuple(budget_ref):
            raise KernelError(stale_revision("execution budget differs from the selected packet strategy"))
        _, root_row = self._exact(execution["execution_root_ref"], "execution_root")
        root = root_row["payload"]
        if (not isinstance(root, Mapping) or root.get("task_ref") != packet["task_ref"]
                or root.get("strategy_id") != execution["strategy_id"]
                or root.get("parent_ref") != packet_scope["execution_root_ref"]):
            raise KernelError(invalid_input("execution root must belong to this task, strategy and packet root"))
        paths = _patterns(body["scope"]["paths"])
        reads, writes = _patterns(inherited_scope["read_paths"]), _patterns(inherited_scope["write_paths"])
        capabilities = body["scope"]["capabilities"]
        allowed_reads = reads if "file.read" in capabilities else ()
        allowed_writes = writes if "file.write" in capabilities else ()
        # The form lists read and write paths together. ScopeBoundary intersects
        # each operation with its own packet permissions during execution.
        allowed = (*allowed_reads, *allowed_writes)
        if any(not any(_covers(parent, path) for parent in allowed) for path in paths):
            raise KernelError(invalid_input("form scope cannot expand packet read/write permissions"))
        for output in execution["outputs"]:
            path = _relative(output["path"])
            if not any(_covers(parent, path) for parent in paths):
                raise KernelError(invalid_input("declared output is outside the branch scope"))
            if "file.write" in capabilities and not any(_covers(parent, path) for parent in allowed_writes):
                raise KernelError(invalid_input("declared output is outside the packet write scope"))

        baseline_sources = {_ref_key(item) for item in baseline["sources"]}
        baseline_key = _ref_key(body["baseline_ref"])
        known_sources = baseline_sources | {baseline_key}
        required_sources = [
            body["task_ref"],
            body["design_packet_ref"],
            body["baseline_ref"],
            body["acceptance_ref"],
            *body["module_refs"],
            *body["source_refs"],
            *(item["requirement_ref"] for item in body["requirement_mapping"]),
            *(raw for item in body["requirement_mapping"] for raw in item["source_refs"]),
            *list(_walk_exact_refs(execution)),
            *list(_walk_exact_refs(body["associations"])),
        ]
        if any(_ref_key(raw) not in known_sources for raw in required_sources):
            raise KernelError(invalid_input("form source references must be captured by the baseline"))

        acceptance_payload = refs[_ref_key(acceptance_ref)]["row"]["payload"]
        try:
            acceptance = validate_contract("acceptance", acceptance_payload)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input("pinned acceptance contract is invalid")) from exc
        acceptance_items = {item["item_id"]: item for item in acceptance["items"]}
        if not any(item["required"] for item in acceptance_items.values()):
            raise KernelError(invalid_input("form requires at least one required acceptance item"))
        mapped_current: set[str] = set()
        for mapping in body["requirement_mapping"]:
            if mapping["requirement_ref"]["object_type"] != "requirement":
                raise KernelError(invalid_input("requirement_mapping requires requirement references"))
            if mapping["coverage"] == "unknown":
                raise KernelError(invalid_input("unknown requirement coverage blocks form freeze"))
            for item_id in mapping["acceptance_item_ids"]:
                item = acceptance_items.get(item_id)
                if item is None:
                    raise KernelError(invalid_input("requirement mapping references an unknown acceptance item"))
                if mapping["coverage"] == "current":
                    mapped_current.add(item_id)
        missing = [
            item_id
            for item_id, item in acceptance_items.items()
            if item["required"] and item_id not in mapped_current
        ]
        if missing and not batch_acceptance:
            raise KernelError(invalid_input("required acceptance items lack current requirement mapping: " + ", ".join(sorted(missing))))
        if batch_acceptance and not mapped_current:
            raise KernelError(invalid_input("branch must map at least one assigned acceptance item"))

        if any(item["blocking"] for item in body["unknowns"]):
            raise KernelError(invalid_input("blocking unknowns prevent a dispatchable form freeze"))

        if not set(body["scope"]["paths"]) <= set(baseline["scope"]["paths"]):
            raise KernelError(invalid_input("form paths cannot exceed the frozen baseline scope"))
        if not set(body["scope"]["capabilities"]) <= set(baseline["capabilities"]):
            raise KernelError(invalid_input("form capabilities cannot exceed the frozen baseline"))

        provenance_fields = [item["field_path"] for item in body["provenance"]]
        if len(provenance_fields) != len(set(provenance_fields)) or not REQUIRED_PROVENANCE_FIELDS <= set(provenance_fields):
            raise KernelError(invalid_input("required handoff fields need unique field provenance"))
        provenance_by_field = {item["field_path"]: item for item in body["provenance"]}
        inherited_owners = {
            "execution_contract.strategy_id": body["design_packet_ref"],
            "execution_contract.packet_scope": body["design_packet_ref"],
            "execution_contract.budget_ref": execution["budget_ref"],
            "execution_contract.execution_root_ref": execution["execution_root_ref"],
        }
        for field, owner_ref in inherited_owners.items():
            source = provenance_by_field[field]
            if source["kind"] != "inherited" or _ref_key(owner_ref) not in {_ref_key(raw) for raw in source["source_refs"]}:
                raise KernelError(invalid_input("inherited execution fields must cite their exact owner"))
        for field in ("execution_contract.outputs", "execution_contract.stop_conditions", "execution_contract.failure_return"):
            if provenance_by_field[field]["kind"] != "user_input":
                raise KernelError(invalid_input("declarative handoff supplements require explicit user_input provenance"))
        for field in ("skill_refs", "rule_refs", "package_refs"):
            if not body["associations"][field] and not any(item["field_path"] == "associations." + field for item in body["unknowns"]):
                raise KernelError(invalid_input("empty associations require an explicit unknown reason"))
        for provenance in body["provenance"]:
            provenance_keys = {_ref_key(raw) for raw in provenance["source_refs"]}
            if not provenance_keys <= known_sources:
                raise KernelError(invalid_input("provenance references are outside the captured baseline"))

        watermarks: dict[tuple[str, str, str, str, str], str] = {}
        for watermark in body["source_watermarks"]:
            raw = watermark["ref"]
            key = _ref_key(raw)
            if key in watermarks:
                raise KernelError(invalid_input("duplicate source watermark"))
            watermarks[key] = watermark["head_version"]
            if key not in known_sources:
                raise KernelError(invalid_input("source watermark is outside the captured baseline"))
            if require_current:
                if allow_task_phase_lineage and _ref_key(raw) == _ref_key(body["task_ref"]):
                    self.contracts.assert_task_phase_lineage(
                        raw, watermark["pointer"], packet_ref=body["design_packet_ref"], head_version=watermark["head_version"],
                    )
                    continue
                head = self.store.get_head(raw["object_type"], raw["object_id"], watermark["pointer"])
                if (
                    head is None
                    or head["revision_id"] != raw["revision_id"]
                    or str(head["head_version"]) != watermark["head_version"]
                ):
                    raise KernelError(stale_revision("source watermark drifted; create a new form revision"))
        expected_watermarks = set(refs)
        if not expected_watermarks <= watermarks.keys():
            raise KernelError(invalid_input("form omits a watermark for a pinned source"))
        return body

    def freeze(self, ctx: CommandContext, payload: Mapping[str, Any]):
        require_scope(self.store, ctx.scope, "design.write")
        try:
            body = validate_branch_task_form(payload)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            detail = exc.message if isinstance(exc, ValidationError) else str(exc)
            raise KernelError(invalid_input(f"invalid branch task form: {detail}")) from exc
        if body["created_by"] != ctx.scope.principal_id:
            raise KernelError(invalid_input("created_by must match the authenticated form owner"))
        expected = self._head_expected(ctx, body["form_id"])

        def write(handles):
            validated = self._validate_body(body, actor=ctx.scope.principal_id, require_current=True,
                                            batch_acceptance=self.batch_acceptance)
            self.require_work_corrections(validated)
            if self.branch_form_guard is not None:
                self.branch_form_guard(validated)
            head = self.store.get_head(FORM_OBJECT_TYPE, body["form_id"], "current")
            actual = str(head["head_version"]) if head else "0"
            if actual != expected.expected_head_version:
                raise KernelError(stale_revision(f"expected head_version {expected.expected_head_version}, actual {actual}"))
            if head and expected.object_ref.revision_id != head["revision_id"]:
                raise KernelError(stale_revision("expected form revision differs from current head"))
            if not head and expected.expected_head_version != "0":
                raise KernelError(stale_revision("new form must expect current head version 0"))
            parent = ObjectRef(self.store.project_id, FORM_OBJECT_TYPE, body["form_id"], head["revision_id"]) if head else None
            schema = FORM_BATCH_SCHEMA_VERSION if self.batch_acceptance else FORM_SCHEMA_VERSION
            ref = handles.records.append_revision(FORM_OBJECT_TYPE, body["form_id"], validated, schema, parent)
            handles.records.publish_head(ref, "current", expected.expected_head_version)
            handles.outcome.object_refs = (ref,)
            handles.outcome.operation_id = body["form_id"]
            handles.audit(
                "execution_flow.task_form_frozen",
                {"form_id": body["form_id"], "schema_version": FORM_SCHEMA_VERSION, "batch_acceptance": self.batch_acceptance},
                object_refs=[ref.to_dict()],
            )

        return UnitOfWork(self.store, ctx, "execution_flow.task_form.freeze").execute(write)

    def require_work_corrections(self, form):
        _, packet = self._exact(form["design_packet_ref"], "execution_packet")
        require_work_dispatch_basis(self.store, form["task_ref"]["object_id"], packet["payload"])

    def read(self, scope: ResolvedScope, ref: ObjectRef) -> dict[str, Any]:
        require_scope(self.store, scope, "project.read")
        if ref.project_id != self.store.project_id or ref.object_type != FORM_OBJECT_TYPE:
            raise KernelError(scope_mismatch("form read requires a local branch task form reference"))
        row = self.store.get_revision(ref)
        if row is None or row["payload_schema"] not in {FORM_SCHEMA_VERSION, FORM_BATCH_SCHEMA_VERSION}:
            raise KernelError(reference_not_found("branch task form revision does not exist"))
        batch_acceptance = row["payload_schema"] == FORM_BATCH_SCHEMA_VERSION
        payload = self._validate_body(row["payload"], require_current=False, batch_acceptance=batch_acceptance)
        state = "current"
        try:
            head = self.store.get_head(FORM_OBJECT_TYPE, ref.object_id, "current")
            if head is None or head["revision_id"] != ref.revision_id:
                raise KernelError(stale_revision("form revision was superseded"))
            self._validate_body(payload, require_current=True, batch_acceptance=batch_acceptance)
        except KernelError as exc:
            if exc.error.code != stale_revision("").code:
                raise
            state = "stale"
        return {"object_ref": {**ref.to_dict(), "digest": row["digest"]}, "payload": payload, "source_state": state}

    def validated_exact_payload(self, raw: Mapping[str, Any], *, require_current: bool, allow_task_phase_lineage: bool = False) -> dict[str, Any]:
        ref, row = self._exact(raw, FORM_OBJECT_TYPE)
        if row["payload_schema"] not in {FORM_SCHEMA_VERSION, FORM_BATCH_SCHEMA_VERSION}:
            raise KernelError(invalid_input("form record has an incompatible payload schema"))
        if require_current:
            head = self.store.get_head(FORM_OBJECT_TYPE, ref.object_id, "current")
            if head is None or head["revision_id"] != ref.revision_id:
                raise KernelError(stale_revision("form revision was superseded; freeze a new revision"))
        return self._validate_body(row["payload"], require_current=require_current, allow_task_phase_lineage=allow_task_phase_lineage,
                                   batch_acceptance=row["payload_schema"] == FORM_BATCH_SCHEMA_VERSION)
