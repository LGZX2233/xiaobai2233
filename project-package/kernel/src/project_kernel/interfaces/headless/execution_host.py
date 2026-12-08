"""Launcher-owned composition of the shipped durable scoped worker.

This module selects built-in providers only. Worker plans and identities come
from trusted host configuration; command payloads cannot change them.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from ...application.attempt.integration_inputs import INPUT_MANIFEST
from ...application.attempt.service import AttemptService
from ...application.design.references import current, exact, ready_environment
from ...application.execution_flow.checker import ExecutionFlowCheckerService
from ...application.execution_flow.dispatch_contracts import DISPATCH_OBJECT_TYPES
from ...application.execution_flow.local_host import TrustedLocalAttemptHost
from ...application.execution_flow.retry import RETRY_TYPE
from ...application.execution_flow.service import ExecutionFlowContractService
from ...application.execution_flow.task_form import FORM_OBJECT_TYPE
from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import ResolvedScope
from ...contracts.enums import Mode
from ...contracts.errors import (
    KernelError,
    capability_unavailable,
    invalid_input,
    required_fact_unknown,
)
from ...evidence import ArtifactStorage
from ...internal.dsh_native import DshNativeExecutor
from ...internal.trusted_scoped_process import TrustedScopedProcessExecutor
from .integration_inputs import validate_integration_form
from .task_resources import prepared_task_root_refs, task_resource_strategy_ids

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


class _NativeDispatchBindings:
    def __init__(self, store, plans, technical, *, batch_acceptance, independent_checkers,
                 integration_strategy_id=None):
        self.store = store
        self.contracts = ExecutionFlowContractService(store)
        self.strategy_ids = frozenset(plans)
        self.technical = technical if technical and technical["enabled"] else None
        self.batch_acceptance = batch_acceptance
        self.integration_strategy_id = integration_strategy_id
        self.independent_checker = bool(independent_checkers)
        self.checker = ExecutionFlowCheckerService(store, trusted_checker_principals=independent_checkers)
        if self.technical and not self.strategy_ids <= set(task_resource_strategy_ids(self.technical)):
            raise ValueError("native DSH strategies must have configured technical roots")
        if integration_strategy_id is not None and (
            not isinstance(integration_strategy_id, str) or integration_strategy_id not in self.strategy_ids
            or not self.technical or not batch_acceptance
        ):
            raise ValueError("integration_strategy_id requires a configured native strategy, technical roots and batch acceptance")

    def _validate(self, packet, strategy_ids):
        unsupported = set(strategy_ids) - self.strategy_ids
        if unsupported:
            raise KernelError(invalid_input(
                "Unsupported provider strategy IDs: " + ", ".join(sorted(unsupported))
                + ". Use configured IDs from deployment: " + ", ".join(sorted(self.strategy_ids))
                + ". Keep business names in plan titles and branch IDs."
            ))
        if self.technical is None:
            return None
        task_ref = ObjectRef.from_dict(packet["task_ref"]).to_dict()
        base, roots = prepared_task_root_refs(self.store, self.technical, task_ref, strategy_ids)
        if ObjectRef.from_dict(packet["scope"]["execution_root_ref"]).to_dict() != base:
            raise KernelError(invalid_input("Packet scope must name the exact prepared base root for its task revision"))
        return roots

    def validate_draft(self, packet):
        self._validate(packet, [strategy["strategy_id"] for strategy in packet["strategies"]])
        if self.technical is not None:
            ready_environment(self.store, packet, strict_binding=True)
            self.contracts.assert_dispatch_draft_basis(packet["task_ref"])
            if self.batch_acceptance:
                self._approved_requirements(packet)

    def _approved_requirements(self, packet):
        requirement_by_acceptance = {}
        for raw in packet["requirement_refs"]:
            ref, row = current(self.store, raw, "requirement")
            for acceptance in row["payload"].get("acceptance_refs", []):
                requirement_by_acceptance[ObjectRef.from_dict(acceptance)] = ref
        approved = {}
        required = set()
        included = set()
        for raw in packet["acceptance_refs"]:
            ref, row = current(self.store, raw, "acceptance")
            requirement = requirement_by_acceptance.get(ref)
            if requirement is None:
                raise KernelError(invalid_input("packet acceptance does not belong to an approved requirement"))
            included.add(ref)
            for item in row["payload"]["acceptance_items"]:
                item_id = item["item_id"]
                if item_id in approved and approved[item_id] != requirement:
                    raise KernelError(invalid_input(f"approved acceptance ID {item_id!r} is ambiguous across requirements"))
                approved[item_id] = requirement
                if item["required"]:
                    required.add(item_id)
        if set(requirement_by_acceptance) - included:
            raise KernelError(invalid_input("packet omits acceptance for a confirmed requirement"))
        return approved, required

    def _validate_approved_acceptance(self, packet, form):
        """A branch assignment inherits the confirmed requirement's criterion IDs."""
        approved, required = self._approved_requirements(packet)
        _, row = current(self.store, form["acceptance_ref"], "execution_flow_acceptance")
        typed_required = {item["item_id"] for item in row["payload"]["items"] if item["required"]}
        missing = sorted(required - typed_required)
        if missing:
            raise KernelError(invalid_input(f"execution-flow acceptance omits approved required criteria: {', '.join(missing)}"))
        for mapping in form["requirement_mapping"]:
            requirement = ObjectRef.from_dict(mapping["requirement_ref"])
            if any(approved.get(item_id) != requirement for item_id in mapping["acceptance_item_ids"]):
                raise KernelError(invalid_input("branch acceptance assignment differs from its exact approved requirement"))

    def validate_form(self, form):
        if self.batch_acceptance and not self.independent_checker:
            raise KernelError(capability_unavailable("independent execution-flow checker is not configured for this project"))
        _, row = current(self.store, form["design_packet_ref"], "execution_packet")
        packet = row["payload"]
        execution = form["execution_contract"]
        strategy_id = execution["strategy_id"]
        roots = self._validate(packet, [strategy_id])
        root_ref = ObjectRef.from_dict(execution["execution_root_ref"])
        if roots is not None and root_ref.to_dict() != roots[strategy_id]:
            raise KernelError(invalid_input("Branch form must name the exact prepared root for its provider strategy"))
        integration_ref = validate_integration_form(self.store, packet, form, root_ref, self.integration_strategy_id)
        if self.technical is not None:
            ready_environment(self.store, packet, strict_binding=True)
            if self.batch_acceptance and self.contracts.task_has_packet(form["task_ref"]):
                for raw in [packet["design_ref"], *packet["rule_refs"]]:
                    current(self.store, raw)
                self._validate_approved_acceptance(packet, form)
                after_seq = 0
                if integration_ref is not None:
                    _, manifest = exact(self.store, integration_ref, INPUT_MANIFEST)
                    after_seq = manifest["commit_seq"]
                if not self.checker.has_before_snapshot(execution["execution_root_ref"], after_seq=after_seq):
                    raise KernelError(required_fact_unknown(
                        "independent checker has no pre-execution snapshot for this exact strategy root"
                    ))
        return root_ref


def _execution_inputs(store):
    """Bind provider reads to exact revisions of its owning project Store."""
    def resolve(packet_ref, root_ref):
        payloads = {}
        for ref, kind, name in ((packet_ref, "execution_packet", "packet"), (root_ref, "execution_root", "root")):
            if not isinstance(ref, ObjectRef) or ref.project_id != store.project_id or ref.object_type != kind:
                raise ValueError("executor input reference belongs to another project/type")
            row = store.get_revision(ref)
            if row is None or sha256_digest(row["payload"]) != row["digest"]:
                raise ValueError("executor exact packet/root revision is missing or changed")
            payloads[name] = row["payload"]
        return payloads

    return resolve


def _branch_prompt(store):
    """Supply a DSH child with the exact business work from its bound form."""
    def payload(raw, kind):
        _, row = exact(store, raw, kind)
        if row["digest"] != raw["digest"]:
            raise ValueError("worker handoff reference digest differs")
        return row["payload"]

    def scoped_requirement(requirement, item_ids):
        if "acceptance_items" not in requirement:
            return requirement
        return {**requirement, "acceptance_items": [item for item in requirement["acceptance_items"]
                                                    if item["item_id"] in item_ids]}

    def resolve(operation):
        branch = payload(operation["dispatch_branch_ref"], DISPATCH_OBJECT_TYPES["branch"])
        form_ref = branch["task_form_ref"]
        form = payload(form_ref, FORM_OBJECT_TYPE)
        criteria = payload(form["acceptance_ref"], "execution_flow_acceptance")["items"]
        mappings = form["requirement_mapping"]
        item_ids = {item_id for mapping in mappings for item_id in mapping["acceptance_item_ids"]}
        requirements = []
        requirement_sources = {}
        for mapping in mappings:
            source_ref = mapping["requirement_ref"]
            revision = ObjectRef.from_dict(source_ref)
            if revision not in requirement_sources:
                requirement_sources[revision] = (source_ref, payload(source_ref, "requirement"), set())
            _, requirement, assigned = requirement_sources[revision]
            assigned.update(mapping["acceptance_item_ids"])
            requirements.append(scoped_requirement(requirement, mapping["acceptance_item_ids"]))
        execution = form["execution_contract"]
        handoff = {
            "branch": form["branch"],
            "dispatch_branch_ref": operation["dispatch_branch_ref"],
            "task_form_ref": form_ref,
            "form_schema_version": form["schema_version"],
            "task_ref": form["task_ref"],
            "design_packet_ref": form["design_packet_ref"],
            "baseline_ref": form["baseline_ref"],
            "module_refs": form["module_refs"],
            "requirements": requirements,
            "requirement_sources": [{"ref": ref, "payload": scoped_requirement(requirement, assigned)}
                                    for ref, requirement, assigned in requirement_sources.values()],
            "requirement_mapping": mappings,
            "acceptance_ref": form["acceptance_ref"],
            "acceptance": [item for item in criteria if item["item_id"] in item_ids],
            "coverage_instructions": (
                "Use requirement_mapping to identify this branch's assignments. "
                "Current means this branch covers the item in full. Partial means it contributes only part of the coverage."
            ),
            "source_refs": form["source_refs"],
            "provenance": form["provenance"],
            "associations": form["associations"],
            "unknowns": form["unknowns"],
            "effective_scope": operation["dispatch_effective_scope"],
            "outputs": execution["outputs"],
            "stop_conditions": execution["stop_conditions"],
            "failure_return": execution["failure_return"],
        }
        task = payload(form["task_ref"], "task")
        if task.get("goal"):
            handoff["task_goal"] = task["goal"]
        if operation.get("output_root_path"):
            handoff["output_directory"] = operation["output_root_path"]
        if retry_ref := operation.get("retry_ref"):
            retry = payload(retry_ref, RETRY_TYPE)
            handoff["retry"] = {"ref": retry_ref, "previous_attempt_ref": retry["previousAttemptRef"],
                                "reason": retry["reason"]}
        integration_ref = operation.get("integration_inputs_ref")
        if integration_ref is not None:
            handoff["integration_inputs"] = [
                {"path": source["relative_path"], "sha256": source["artifact_ref"]["sha256"],
                 "branch_id": source["branch_ref"]["object_id"]}
                for source in payload(integration_ref, INPUT_MANIFEST)["sources"]
            ]
        return json.dumps(handoff, ensure_ascii=False, allow_nan=False)

    return resolve


def compose_executor(store, config, mode):
    """Select a built-in test model executor for ordinary attempt.start."""
    raw = config.get("executor")
    if raw is None:
        return {}
    if config.get("execution_flow") is not None:
        raise ValueError("executor and execution_flow cannot both configure a provider")
    required = {"kind", "journal_path", "executable", "config_path", "plans"}
    optional = {"credential_file", "session_id"}
    if (not isinstance(raw, dict) or not required <= raw.keys() or set(raw) - required - optional
            or raw.get("kind") != "dsh_process"):
        raise ValueError("executor requires kind=dsh_process and exact trusted launcher configuration")
    if mode != Mode.TEST:
        raise ValueError("configured DSH executor is supported only in explicit test mode")
    if not {"project.read", "attempt.execute"} <= set(config["capabilities"]):
        raise ValueError("configured executor requires project.read and attempt.execute")
    if not isinstance(raw["journal_path"], str) or not Path(raw["journal_path"]).is_absolute():
        raise ValueError("executor.journal_path must be an absolute path")
    if not isinstance(raw["plans"], dict) or not raw["plans"]:
        raise ValueError("executor.plans must contain deployment-owned strategy prompts")
    artifacts = config.get("artifact_root")
    if not isinstance(artifacts, str) or not Path(artifacts).is_absolute():
        raise ValueError("configured executor requires an absolute artifact_root")
    session_id = raw.get("session_id")
    if session_id is None:
        session_id = "executor-" + sha256_digest({
            "project_id": store.project_id, "store_id": store.store_id,
            "principal": config["principal"], "journal_path": str(Path(raw["journal_path"]).resolve()),
        })[:40]
    if not isinstance(session_id, str) or not _ID.fullmatch(session_id):
        raise ValueError("executor.session_id must be a bounded trusted session identifier")
    from ...internal.dsh_process import DshProcessExecutor

    executor = DshProcessExecutor(
        raw["journal_path"], plans=raw["plans"], executable=raw["executable"],
        config_path=raw["config_path"], credential_file=raw.get("credential_file"),
        execution_input_resolver=_execution_inputs(store),
    )
    return {"executor": executor, "session_id": session_id, "close_providers": executor.close}


def checker_principals(value):
    """Validate trust configuration without deriving grants from identity names."""
    if not isinstance(value, list) or len(value) > 100 or any(
        not isinstance(item, str) or not _ID.fullmatch(item) for item in value
    ) or len(set(value)) != len(value):
        raise ValueError("execution_flow_checker_principals requires up to 100 unique principal IDs")
    return tuple(value)


def compose_execution_host(store, config, mode, *, technical=None):
    """Return session kwargs for an explicitly selected test-only worker.

    Owners can send to this configured worker, but only its authenticated
    principal receives the stable session ID required to consume the handoff.
    """
    raw = config.get("execution_flow")
    if raw is None:
        return {}
    if config.get("executor") is not None:
        raise ValueError("executor and execution_flow cannot both configure a provider")
    required = {"kind", "host_id", "principal", "session_id", "journal_path", "plans"}
    kind = raw.get("kind") if isinstance(raw, dict) else None
    if kind == "dsh_process":
        required |= {"executable", "config_path"}
    optional = {"consume_frozen_on_send"}
    if kind == "dsh_native":
        optional.update(("batch_acceptance", "integration_strategy_id", "local_preflight"))
    if kind == "dsh_process":
        optional.add("credential_file")
    if not isinstance(raw, dict) or not required <= raw.keys() or set(raw) - required - optional or kind not in {"trusted_scoped_process", "dsh_process", "dsh_native"}:
        raise ValueError("execution_flow requires a supported built-in kind and exact trusted host/worker configuration")
    if mode != Mode.TEST:
        raise ValueError("configured execution_flow workers are supported only in explicit test mode")
    consume_frozen_on_send = raw.get("consume_frozen_on_send", False)
    if type(consume_frozen_on_send) is not bool:
        raise ValueError("execution_flow.consume_frozen_on_send must be a boolean")
    if kind == "dsh_native" and not consume_frozen_on_send:
        raise ValueError("native DSH requires consumption of the original frozen send")
    batch_acceptance = raw.get("batch_acceptance", False)
    if type(batch_acceptance) is not bool:
        raise ValueError("execution_flow.batch_acceptance must be a boolean")
    local_preflight = raw.get("local_preflight", False)
    if type(local_preflight) is not bool:
        raise ValueError("execution_flow.local_preflight must be a boolean")
    for key in ("host_id", "principal", "session_id"):
        if not isinstance(raw[key], str) or not _ID.fullmatch(raw[key]):
            raise ValueError(f"execution_flow.{key} must be a bounded principal/host/session identifier")
    journal = raw["journal_path"]
    if not isinstance(journal, str) or not journal or not Path(journal).is_absolute():
        raise ValueError("execution_flow.journal_path must be an absolute path")
    if not isinstance(raw["plans"], dict) or not raw["plans"]:
        raise ValueError("execution_flow.plans must contain named fixed worker plans")
    artifacts = config.get("artifact_root")
    if not isinstance(artifacts, str) or not Path(artifacts).is_absolute():
        raise ValueError("execution_flow requires an absolute artifact_root")
    worker_caps = frozenset({"project.read", "attempt.execute"})
    is_worker = config["principal"] == raw["principal"]
    if is_worker and not worker_caps <= set(config["capabilities"]):
        raise ValueError("execution_flow worker principal requires project.read and attempt.execute")
    if kind == "dsh_process":
        from ...internal.dsh_process import DshProcessExecutor

        executor = DshProcessExecutor(
            journal, plans=raw["plans"], executable=raw["executable"], config_path=raw["config_path"],
            credential_file=raw.get("credential_file"),
            execution_input_resolver=None if consume_frozen_on_send else _execution_inputs(store),
            branch_prompt_resolver=_branch_prompt(store) if consume_frozen_on_send else None,
        )
    elif kind == "dsh_native":
        executor = DshNativeExecutor(journal, plans=raw["plans"], branch_prompt_resolver=_branch_prompt(store))
    else:
        executor = TrustedScopedProcessExecutor(journal, plans=raw["plans"])
    try:
        dispatch_bindings = None
        if kind == "dsh_native":
            independent = set(checker_principals(config.get("execution_flow_checker_principals", []))) - {
                config["principal"], raw["principal"],
            }
            if local_preflight and (not batch_acceptance or not technical or not technical["enabled"]
                                    or len(independent) != 1):
                raise ValueError("local preflight requires task resources, batch acceptance and one independent checker")
            dispatch_bindings = _NativeDispatchBindings(
                store, executor.plans, technical, batch_acceptance=batch_acceptance, independent_checkers=independent,
                integration_strategy_id=raw.get("integration_strategy_id"),
            )
        scope = ResolvedScope(
            store.project_id, store.store_id, raw["principal"],
            worker_caps | {"execution_flow.host.event"}, mode.value,
            session_id=raw["session_id"],
        )
        attempts = AttemptService(store, executor=executor, artifact_storage=ArtifactStorage(Path(artifacts)))
        adapter = TrustedLocalAttemptHost(
            store, attempts, host_id=raw["host_id"], provider_id=executor.provider_id, scope=scope,
            consume_frozen_on_send=consume_frozen_on_send, dispatch_bindings=dispatch_bindings,
        )
        result = {
            "executor": executor,
            "execution_flow_dispatch_adapter": adapter,
            "execution_flow_trusted_host_principals": {raw["principal"]: dict(adapter.host)},
            "session_id": raw["session_id"] if is_worker else None,
            "close_providers": executor.close,
        }
        if kind == "dsh_native":
            result["native_execution"] = executor
            result["require_latest_dispatch_draft"] = True
            if local_preflight:
                result["native_preflight_principal"] = next(iter(independent))
        return result
    except BaseException:
        executor.close()
        raise


def main(argv=None):
    """Publish a reviewed checker mapping using explicit trusted host config."""
    import argparse
    import json

    from ...application.execution_flow.checker import ExecutionFlowCheckerService
    from ...contracts import sha256_digest
    from ...contracts.dto import CommandContext
    from .host import open_session

    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--architecture-input", type=Path, required=True)
    parser.add_argument("--object-id", required=True)
    parser.add_argument("--idempotency-key", required=True)
    parser.add_argument("--expected-head-version", default="0")
    args = parser.parse_args(argv)
    config = json.loads(args.config.read_text(encoding="utf-8"))
    body = json.loads(args.architecture_input.read_text(encoding="utf-8"))
    with open_session(config) as session:
        session.require_project_write()
        scope = ResolvedScope(session.store.project_id, session.store.store_id, config["principal"],
                              frozenset(config["capabilities"]), config["mode"])
        ctx = CommandContext(scope, "publish-" + args.idempotency_key, args.idempotency_key,
                             sha256_digest(body), ())
        service = ExecutionFlowCheckerService(session.store, trusted_checker_principals=checker_principals(
            config.get("execution_flow_checker_principals", [])))
        receipt = service.publish_input(ctx, args.object_id, body, expected_head_version=args.expected_head_version)
        print(json.dumps(receipt.to_dict(), ensure_ascii=False))
        return 0 if receipt.status == "accepted" else 1


if __name__ == "__main__":
    raise SystemExit(main())
