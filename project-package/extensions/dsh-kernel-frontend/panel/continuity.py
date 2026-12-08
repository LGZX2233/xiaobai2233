"""Commit explicit Workbench choices against the authenticated project binding."""

import argparse
import json
import sqlite3
import sys
from pathlib import Path

from project_kernel.application.execution_flow.candidates import (
    CHECKED_CANDIDATE_CAPABILITY,
    PREPARE_CHECKED_CANDIDATE,
    ExecutionFlowCandidateService,
)
from project_kernel.application.execution_flow.retry import RECORD_RETRY, record_retry
from project_kernel.application.module_collaboration import (
    ACTIONS as COLLABORATION_ACTIONS,
)
from project_kernel.application.module_collaboration import (
    CLAIM_CREATE,
    CREATION_ACTIONS,
    MEMBERSHIP_ACTIONS,
    ModuleCollaborationService,
)
from project_kernel.application.project_combination import (
    CANDIDATE_ACTION,
    PACKAGE_ACTION,
    PREPARE_CAPABILITY,
    ProjectCombinationService,
)
from project_kernel.application.project_workbench import CAPABILITY as WORKBENCH_CAPABILITY
from project_kernel.application.project_workbench import ProjectWorkbenchService
from project_kernel.application.work_branch_decisions import (
    BRANCH_DECISIONS,
    branch_decision_receipt,
    configured_decision_capabilities,
    decide_work_branch,
    require_branch_action,
)
from project_kernel.application.workbench_operations import WorkbenchOperations, operation_ref
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import CommandContext, ObjectRef, ResolvedScope
from project_kernel.contracts.errors import KernelError
from project_kernel.data.store.store import Store
from project_kernel.evidence.artifact_store import read_only_artifact_verifier
from project_kernel.interfaces.headless.artifact_capture import _read_file
from project_kernel.interfaces.headless.project_impact import (
    DECISION_CAPABILITY,
    decide_project_impact,
)
from project_kernel.interfaces.headless.project_lineage import LINK_CAPABILITY, link_project_result

WORKBENCH_PRINCIPAL = "dsh-workbench-operator"
OPERATOR_ACTIONS = MEMBERSHIP_ACTIONS | CREATION_ACTIONS
NATIVE_ACTIONS = (COLLABORATION_ACTIONS - OPERATOR_ACTIONS) | {"assign-work-deliverable", "update-work-deliverable"}
PRIVATE_ACTIONS = OPERATOR_ACTIONS | NATIVE_ACTIONS


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("project_id")
    parser.add_argument("store_id")
    parser.add_argument("session_id")
    parser.add_argument("root", type=Path)
    parser.add_argument("--membership-admin", action="store_true")
    parser.add_argument("--decision-admin", action="store_true")
    parser.add_argument("--operation-channel", choices=("public", "operator", "native"))
    args = parser.parse_args()
    action = None
    try:
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if (config["project_id"], config["store_id"]) != (args.project_id, args.store_id):
            raise ValueError("project configuration does not match the authenticated binding")
        path = Path(config["store_path"])
        if not path.is_absolute() or not path.is_file():
            raise OSError("the bound project data is missing")
        request = json.loads(sys.stdin.read(98305))
        action = request.pop("action")
        original = request["input"]["action"] if action == "operation-register" else action
        channel = args.operation_channel
        recovery = {"operation-list", "operation-status", "operation-cancel", "operation-acknowledge"}
        if ((channel is not None and original in PRIVATE_ACTIONS
             and original not in (OPERATOR_ACTIONS if channel == "operator" else NATIVE_ACTIONS if channel == "native" else ()))
                or (channel == "native" and original not in NATIVE_ACTIONS | recovery)):
            print(json.dumps({"code": "PERMISSION_DENIED"}))
            return
        capabilities = {DECISION_CAPABILITY, LINK_CAPABILITY, WORKBENCH_CAPABILITY}
        if args.membership_admin and original in MEMBERSHIP_ACTIONS:
            capabilities.add("project.admin")
        if original in {"prepare-formal-work", "create-formal-root"} and config["mode"] == "test" and "design.write" in config["capabilities"]:
            capabilities.add("design.write")
        if original in {CANDIDATE_ACTION, PACKAGE_ACTION}:
            capabilities.add(PREPARE_CAPABILITY)
        if original == PREPARE_CHECKED_CANDIDATE and {"project.read", "attempt.execute"} <= set(config["capabilities"]):
            capabilities.update({"project.read", CHECKED_CANDIDATE_CAPABILITY})
        if original == RECORD_RETRY and "dispatch.confirm" in config["capabilities"]:
            capabilities.add("dispatch.confirm")
        if original in BRANCH_DECISIONS and "project.read" in config["capabilities"]:
            capabilities.add("project.read")
            capabilities.update(configured_decision_capabilities(config))
            if args.decision_admin and channel == "operator":
                capabilities.add("project.admin")
        scope = ResolvedScope(args.project_id, args.store_id, WORKBENCH_PRINCIPAL, frozenset(capabilities),
                              config["mode"], session_id=args.session_id)
        store = Store.open_project(path, args.project_id, args.store_id,
                                   read_only=action in {"operation-list", "operation-status", "read-work-sessions"},
                                   require_identity=True)
        try:
            if action == "decide-impact":
                receipt = decide_project_impact(store, scope, **request)
            elif action == "attach-result":
                receipt = link_project_result(store, scope, root=args.root, **request)
            else:
                receipt, response = continue_workbench(store, scope, args.root, config, action, request, channel=channel)
            if receipt is not None:
                dispatch_granted = (action in {"claim-work-conversation", CLAIM_CREATE}
                                    and receipt.get("dispatchGranted") is True)
                receipt = {field: value for field, value in receipt.items() if field != "dispatchGranted"}
                if receipt["status"] == "committed" or action == "operation-status":
                    response = {"status": receipt["status"], "receipt": receipt}
                    decision = branch_decision_receipt(store, scope, receipt)
                    if decision is not None:
                        response["receipt"] = {**receipt, "branchDecision": decision}
                    if dispatch_granted:
                        response["dispatchGranted"] = True
                    if receipt.get("command", "").removeprefix("workbench.") in PRIVATE_ACTIONS:
                        response["pins"] = [
                            {**raw, "digest": row["digest"]} for raw in receipt.get("object_refs", ())
                            if (row := store.get_revision(ObjectRef.from_dict(raw))) is not None
                        ]
                else:
                    error = receipt["error"]
                    capacity = (action in {"reserve-work-conversation", "bind-work-conversation"}
                                and error["code"] == "INVALID_INPUT"
                                and {"key": "work_session_limit", "value": "24"} in error.get("safe_details", ()))
                    response = {"code": "WORK_SESSION_LIMIT" if capacity else error["code"]}
        finally:
            store.close()
    except KernelError as error:
        code = error.error.code
        response = {"code": "OPERATION_NOT_FOUND" if action == "operation-status" and code == "REFERENCE_NOT_FOUND" else code}
    except (KeyError, ValueError, TypeError):
        response = {"code": "INVALID_INPUT"}
    except (OSError, sqlite3.Error):
        response = {"code": "TEMPORARY_UNAVAILABLE"}
    print(json.dumps(response, ensure_ascii=False, separators=(",", ":")))


def continue_workbench(store, scope, root, config, action, request, *, channel=None):
    if action == "read-work-sessions":
        service = ProjectWorkbenchService(store, scope, root, _read_file)
        return None, {"sessions": service.work_native_sessions(request["workId"])}
    operations = WorkbenchOperations(
        store, scope, allowed_actions=NATIVE_ACTIONS if channel == "native" else None,
        excluded_actions=NATIVE_ACTIONS if channel == "operator" else PRIVATE_ACTIONS if channel == "public" else (),
    )
    if action == "operation-list":
        return None, operations.list(request["input"].get("workId"))
    if action == "operation-register":
        original, payload = request["input"]["action"], request["input"]["input"]
        if original in MEMBERSHIP_ACTIONS and not scope.has("project.admin"):
            return None, {"code": "PERMISSION_DENIED"}
        if original in {"prepare-formal-work", "create-formal-root"} and not scope.has("design.write"):
            return None, {"code": "PERMISSION_DENIED"}
        if original == PREPARE_CHECKED_CANDIDATE and not scope.has(CHECKED_CANDIDATE_CAPABILITY):
            return None, {"code": "PERMISSION_DENIED"}
        if original == RECORD_RETRY and not scope.has("dispatch.confirm"):
            return None, {"code": "PERMISSION_DENIED"}
        if original in BRANCH_DECISIONS:
            require_branch_action(store, scope, original, payload)
        return None, {"operation": operations.register(original, payload)}
    key = request["key"]
    if action in {"operation-acknowledge", "operation-cancel"}:
        cancel = action == "operation-cancel"
        operations.close(key, cancel=cancel)
        return None, {"cancelled" if cancel else "acknowledged": True}
    unknown = {"code": "OPERATION_OUTCOME_UNKNOWN"}
    if action == "operation-status":
        return operations.status(key), unknown
    payload = request["input"]
    if action in BRANCH_DECISIONS:
        if not operation_ref(key):
            return None, {"code": "INVALID_INPUT"}
        require_branch_action(store, scope, action, payload)
    if operation_ref(key):
        ref = key
    else:
        historical = operations.historical_receipt(key, action=action, payload=payload)
        if historical is not None:
            return historical, unknown
        ref = operations.register(action, payload, legacy_key=key)["ref"]
    owner_key = operations.claim(ref, action, payload)
    if owner_key is None:
        # Only the initial claimant can invoke the owner. Later requests may read its receipt.
        return operations.status(key), unknown
    if action in COLLABORATION_ACTIONS:
        receipt = ModuleCollaborationService(store, scope).execute(action, owner_key, payload,
                                                                 source=request.get("source"))
    elif action == PREPARE_CHECKED_CANDIDATE:
        service = ExecutionFlowCandidateService(
            store, trusted_checker_principals=config.get("execution_flow_checker_principals", ()),
            artifact_verifier=read_only_artifact_verifier(config.get("artifact_root")),
        )
        key = f"wb-{owner_key}"
        context = CommandContext(scope, key, key, sha256_digest(payload))
        receipt = service.prepare_checked_candidate(context, payload).to_dict()
    elif action == RECORD_RETRY:
        key = f"wb-{owner_key}"
        context = CommandContext(scope, key, key, sha256_digest({"action": action, "input": payload}))
        receipt = record_retry(store, context, payload).to_dict()
    elif action in BRANCH_DECISIONS:
        receipt = decide_work_branch(store, scope, action, f"wb-{owner_key}", payload).to_dict()
    elif action in {CANDIDATE_ACTION, PACKAGE_ACTION}:
        service = ProjectCombinationService(
            store, scope, trusted_checkers=config.get("execution_flow_checker_principals", ()),
            verifier=read_only_artifact_verifier(config.get("artifact_root")),
        )
        receipt = service.execute(action, owner_key, payload)
    else:
        service = ProjectWorkbenchService(store, scope, root, _read_file)
        receipt = service.execute(action, owner_key, payload, source=request.get("source"))
    if operation_ref(key):
        receipt = {field: value for field, value in receipt.items() if field != "idempotency_key"}
    return receipt, unknown


if __name__ == "__main__":
    main()
