"""Trusted local DSH workspace registration and resolution through the Kernel registry."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import tempfile
import uuid
from pathlib import Path

from project_kernel.application.work_branch_decisions import (
    BRANCH_DECISIONS,
    configured_decision_capabilities,
)
from project_kernel.contracts.dto import ResolvedScope
from project_kernel.contracts.errors import KernelError
from project_kernel.data.identity.registry import IdentityRegistry
from project_kernel.data.store.store import Store
from project_kernel.interfaces.headless.task_resources import technical_configuration
from project_kernel.knowledge.project_learning import REVIEW_CAPABILITY, ProjectLearning

HOST = "dsh-local"
PRINCIPAL = "dsh-local-project"
CONFIG_NAME = "dsh-kernel.json"
COLLABORATION_NAME = "dsh-collaboration-v1.json"
COLLABORATION_APPROVAL_NAME = "dsh-collaboration-approval-v1.json"
WORKBENCH_MEMBERSHIP_NAME = "dsh-workbench-membership-v1.json"
_STRATEGIES = ("branch-a", "branch-b", "integration")
_CHECKER = "dsh-local-independent-checker"


class LearningPolicyConflict(ValueError):
    pass


class MembershipOperatorConflict(ValueError):
    pass


def _workspace(root: Path, directory: Path) -> Path:
    if not directory.is_absolute():
        raise ValueError("workspace must be absolute")
    directory = directory.resolve(strict=True)
    if not directory.is_dir():
        raise ValueError("workspace must be a directory")
    if directory.is_relative_to(root) or root.is_relative_to(directory):
        raise ValueError("workspace overlaps the DSH project control directory")
    return directory


def _default_config(project: dict) -> dict:
    return {
        "project_id": project["project_id"], "store_id": project["store_id"],
        "store_path": str(project["store_path"]), "principal": PRINCIPAL,
        "mode": "production", "capabilities": ["project.read", "knowledge.write"],
        "tool_profile": "compact", "tool_names": "short", "allow_commands": True,
        "require_persisted_identity": True,
    }


def _collaboration_config(project: dict) -> dict:
    config = _default_config(project)
    control = Path(config["store_path"]).parent
    config.update(
        mode="test",
        capabilities=[*config["capabilities"], "design.write", "rules.publish", "dispatch.confirm",
                      "attempt.execute", "delivery.apply", "execution_flow.contract.write", "module.register"],
        workbench_capabilities=["verification.review"],
        deployment_discovery=True,
        environment={"kind": "python"},
        artifact_root=str(control / "collaboration-artifacts"),
        artifact_capture={"kind": "attempt_files"},
        delivery={"kind": "bundle", "exports_root": str(control / "collaboration-exports"),
                  "provision_target": True, "target_id": "dsh-collaboration-test-bundle"},
        execution_flow={
            "kind": "dsh_native", "host_id": "dsh-local-collaboration",
            "principal": "dsh-local-branch", "session_id": "dsh-local-worker",
            "journal_path": str(control / "collaboration-native.sqlite3"),
            "plans": {key: {"prompt": "Use the frozen branch's business inputs and scope. "
                            "Return actual work and unresolved items via this host.",
                            "timeout_seconds": 600} for key in _STRATEGIES},
            "consume_frozen_on_send": True, "batch_acceptance": True, "local_preflight": True,
            "integration_strategy_id": "integration",
        },
        execution_flow_checker_principals=[_CHECKER],
        task_resources={
            "enabled": True, "kind": "local_python", "project_root": str(project["canonical_root"]),
            "state_path": str(control / "collaboration-resources.json"),
            "roots_dir": f".kernel-collaboration-{project['project_id'][4:16]}",
            "resource_prefix": "dsh-collaboration",
            "recipe": {"title": "Local Python",
                       "dependencies": [{"name": "python", "version_spec": ">=3.12,<3.15"}]},
            "budget": {"max_attempts": 2, "max_wall_seconds": 600,
                       "max_input_tokens": 80_000, "max_output_tokens": 12_000},
            "network_policy": {"network": "offline-application", "allowed_hosts": [], "blocked_hosts": ["*"]},
            "rules": {"data_rules": [], "reason": "Preserve original project inputs and use the test bundle target."},
            "strategy_ids": list(_STRATEGIES),
        },
        instructions=(
            "当前目录已启用受管协作试验。仅在任务确需持久设计、分支或独立交付时采用。"
            "从 deployment 获取配置、精确资源和当前限制。确认版本后按冻结表单执行。"
            "无 ACK 或效果未知时观察原操作。缺少独立验收或可信批准时保留待处理。"
        ),
    )
    return config


def _approval_config(project: dict) -> dict:
    return {"project_id": project["project_id"], "store_id": project["store_id"],
            "store_path": str(project["store_path"]), "principal": "dsh-test-review-operator",
            "mode": "test", "capabilities": ["approval.decide"]}


def _config_path(store_path: Path, name: str = CONFIG_NAME) -> Path:
    path = store_path.with_name(name)
    if path.resolve() != path:
        raise ValueError("project configuration path must be a local file")
    return path


def _ensure_config(path: Path, config: dict) -> None:
    if path.exists():
        if json.loads(path.read_text(encoding="utf-8")) != config:
            raise ValueError("project configuration differs from its registered defaults")
        return
    _write_config(path, config)


def _write_config(path: Path, config: dict) -> None:
    fd, name = tempfile.mkstemp(prefix=".dsh-config-", dir=path.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(config, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _response(project: dict, directory: Path) -> dict:
    if Path(project["canonical_root"]) != directory:
        raise ValueError("project root differs from its registered directory")
    config_path = _config_path(project["store_path"])
    if not config_path.is_file():
        raise ValueError("active project configuration is missing")
    if json.loads(config_path.read_text(encoding="utf-8")) != _default_config(project):
        raise ValueError("project configuration differs from its registered defaults")
    collaboration_path = _config_path(project["store_path"], COLLABORATION_NAME)
    enabled = collaboration_path.exists()
    decision_actions = []
    if enabled:
        collaboration = _collaboration_config(project)
        older_collaboration = {key: value for key, value in collaboration.items() if key != "workbench_capabilities"}
        configured = json.loads(collaboration_path.read_text(encoding="utf-8"))
        if configured not in (collaboration, older_collaboration):
            raise ValueError("collaboration configuration differs from its trusted profile")
        grants = configured_decision_capabilities(configured)
        decision_actions = [action for action, capability in BRANCH_DECISIONS.items() if capability in grants]
    approval_path = _config_path(project["store_path"], COLLABORATION_APPROVAL_NAME)
    if enabled:
        approval = _approval_config(project)
        legacy = {**approval, "principal": "dsh-local-test-review-operator",
                  "capabilities": ["project.read", "approval.decide"]}
        if json.loads(approval_path.read_text(encoding="utf-8")) not in (approval, legacy):
            raise ValueError("test approval configuration differs from its trusted profile")
    membership = _config_path(project["store_path"], WORKBENCH_MEMBERSHIP_NAME)
    admin_session = None
    if membership.exists():
        entitlement = json.loads(membership.read_text(encoding="utf-8"))
        if (not isinstance(entitlement, dict) or set(entitlement) != {"projectId", "storeId", "sessionId"}
                or entitlement["projectId"] != project["project_id"] or entitlement["storeId"] != project["store_id"]
                or not _valid_admin_session(entitlement["sessionId"])):
            raise ValueError("invalid Workbench membership entitlement")
        admin_session = entitlement["sessionId"]
    return {"projectId": project["project_id"], "storeId": project["store_id"],
            "name": project["display_name"], "directory": str(directory), "configPath": str(config_path),
            "collaborationConfigPath": str(collaboration_path) if enabled else None,
            "collaborationApprovalPath": str(approval_path) if enabled else None,
            "workbenchBranchDecisionActions": decision_actions,
            **({"workbenchMembershipAdminSession": admin_session} if admin_session is not None else {})}


def resolve_project(root: Path, directory: Path) -> dict:
    try:
        directory = _workspace(root, directory)
    except (OSError, ValueError):
        return {"project": None, "canRegister": False}
    if not (root / "shared.sqlite").exists():
        return {"project": None, "canRegister": True}
    registry = IdentityRegistry(root, read_only=True)
    try:
        project = registry.bound_root(HOST, os.path.normcase(str(directory)))
        return {"project": _response(project, directory) if project else None, "canRegister": project is None}
    finally:
        registry.close()


def _valid_admin_session(value):
    return isinstance(value, str) and 1 <= len(value) <= 128 and value[0].isalnum() and all(
        char.isascii() and (char.isalnum() or char in "._:-") for char in value
    )


def enroll_workbench_operator(root: Path, directory: Path, session_id: str) -> dict:
    if not _valid_admin_session(session_id):
        raise ValueError("invalid Workbench enrollment session")
    directory = _workspace(root, directory)
    if not (root / "shared.sqlite").is_file():
        return {"project": None}
    registry = IdentityRegistry(root)
    try:
        with registry.write_transaction():
            project = registry.bound_root(HOST, os.path.normcase(str(directory)))
            if project is None:
                return {"project": None}
            current = _response(project, directory)
            existing = current.get("workbenchMembershipAdminSession")
            if existing is not None and existing != session_id:
                raise MembershipOperatorConflict("a Workbench operator is already enrolled")
            if existing is None:
                _ensure_config(_config_path(project["store_path"], WORKBENCH_MEMBERSHIP_NAME), {
                    "projectId": project["project_id"], "storeId": project["store_id"], "sessionId": session_id,
                })
            return {"project": _response(project, directory)}
    finally:
        registry.close()


def register_project(root: Path, directory: Path, *, learning_enabled: bool | None = None,
                     workbench_admin_session: str | None = None) -> dict:
    if workbench_admin_session is not None and not _valid_admin_session(workbench_admin_session):
        raise ValueError("invalid Workbench registration session")
    directory = _workspace(root, directory)
    key = os.path.normcase(str(directory))
    project_id = "dsh-" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:40]
    registry = IdentityRegistry(root)
    try:
        name = directory.name or directory.anchor
        with registry.write_transaction():
            project = registry.bound_root(HOST, key)
            if project:
                _ensure_config(_config_path(project["store_path"]), _default_config(project))
                return _response(project, directory)
            original = registry.provision_intent(project_id)
            if original is None:
                original = registry.begin_provision(
                    PRINCIPAL, project_id, name, str(directory), "pr-" + uuid.uuid4().hex
                )
            elif Path(original["canonical_root"]) != directory:
                raise ValueError("provisioning intent belongs to a different workspace")

        with registry.write_transaction():
            receipt = registry.reconcile(original["provision_request_id"])
            project = {**receipt, "store_path": registry.project_store_path(project_id)}
            _ensure_config(_config_path(project["store_path"]), _default_config(project))
            if workbench_admin_session is not None:
                _ensure_config(_config_path(project["store_path"], WORKBENCH_MEMBERSHIP_NAME), {
                    "projectId": project_id, "storeId": project["store_id"], "sessionId": workbench_admin_session,
                })
            if learning_enabled is not None:
                scope = ResolvedScope(project_id, project["store_id"], PRINCIPAL,
                                      frozenset({"project.read", "knowledge.write", REVIEW_CAPABILITY}), "production")
                store = Store.open_project(project["store_path"], project_id, project["store_id"], require_identity=True)
                try:
                    result = ProjectLearning(store, scope).initialize_policy(enabled=learning_enabled)
                    if result["status"] != "accepted":
                        raise ValueError("unable to establish the project learning policy")
                except KernelError as error:
                    if error.error.code == "IDEMPOTENCY_CONFLICT":
                        raise LearningPolicyConflict from error
                    raise
                finally:
                    store.close()
            registry.bind(project_id, HOST, "root", key, "0")
            return _response(registry.bound_root(HOST, key), directory)
    finally:
        registry.close()


def enable_collaboration(root: Path, directory: Path) -> dict:
    directory = _workspace(root, directory)
    if not (root / "shared.sqlite").is_file():
        return {"project": None}
    registry = IdentityRegistry(root)
    try:
        with registry.write_transaction():
            project = registry.bound_root(HOST, os.path.normcase(str(directory)))
            if project is None:
                return {"project": None}
            current = _response(project, directory)
            if current["collaborationConfigPath"]:
                return {"project": current}
            config = _collaboration_config(project)
            technical_configuration(config["task_resources"])
            runs = directory / config["task_resources"]["roots_dir"]
            if runs.exists():
                raise ValueError("managed roots path is already in use")
            for key, path in (("artifact_root", config["artifact_root"]),
                              ("exports_root", config["delivery"]["exports_root"])):
                target = Path(path)
                if target.resolve() != target or (target.exists() and not target.is_dir()):
                    raise ValueError(f"{key} must be a regular control directory")
                target.mkdir(exist_ok=True)
            _ensure_config(_config_path(project["store_path"], COLLABORATION_APPROVAL_NAME), _approval_config(project))
            _ensure_config(_config_path(project["store_path"], COLLABORATION_NAME), config)
            return {"project": _response(project, directory)}
    finally:
        registry.close()


def enable_branch_adoption(root: Path, directory: Path, session_id: str, project_id: str, store_id: str) -> dict:
    directory = _workspace(root, directory)
    if not (root / "shared.sqlite").is_file():
        return {"problem": "scope_mismatch"}
    registry = IdentityRegistry(root)
    try:
        with registry.write_transaction():
            project = registry.bound_root(HOST, os.path.normcase(str(directory)))
            if project is None or (project["project_id"], project["store_id"]) != (project_id, store_id):
                return {"problem": "scope_mismatch"}
            current = _response(project, directory)
            if not _valid_admin_session(session_id) or current.get("workbenchMembershipAdminSession") != session_id:
                return {"problem": "permission_denied"}
            if current["collaborationConfigPath"] is None:
                return {"problem": "collaboration_not_enabled"}
            if "adopt-work-branch" not in current["workbenchBranchDecisionActions"]:
                # _response checked that the prior profile exactly matches the
                # trusted original. The registry writer lock serializes upgrades.
                _write_config(_config_path(project["store_path"], COLLABORATION_NAME), _collaboration_config(project))
            return {"project": _response(project, directory)}
    finally:
        registry.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    operations = {"resolve": resolve_project, "register": register_project, "enable-collaboration": enable_collaboration}
    parser.add_argument("operation", choices=(*operations, "enroll-workbench-operator", "enable-branch-adoption"))
    parser.add_argument("data_root", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--learning-enabled", choices=("true", "false"))
    parser.add_argument("--workbench-admin-session")
    parser.add_argument("--expected-project-id")
    parser.add_argument("--expected-store-id")
    args = parser.parse_args()
    if not args.data_root.is_absolute():
        parser.error("project data directory must be absolute")
    root = args.data_root.resolve()
    try:
        if args.operation == "enable-branch-adoption":
            if args.learning_enabled is not None or not all((args.workbench_admin_session, args.expected_project_id, args.expected_store_id)):
                parser.error("enabling branch adoption requires an authenticated management session and project identity")
            result = enable_branch_adoption(root, args.directory, args.workbench_admin_session,
                                            args.expected_project_id, args.expected_store_id)
        elif args.operation == "enroll-workbench-operator":
            if args.learning_enabled is not None or args.workbench_admin_session is None:
                parser.error("operator enrollment requires a Workbench session")
            result = enroll_workbench_operator(root, args.directory, args.workbench_admin_session)
        elif args.learning_enabled is not None or args.workbench_admin_session is not None:
            if args.operation != "register":
                parser.error("learning policy applies only during project registration")
            learning_enabled = None if args.learning_enabled is None else args.learning_enabled == "true"
            result = register_project(root, args.directory, learning_enabled=learning_enabled,
                                      workbench_admin_session=args.workbench_admin_session)
        else:
            result = operations[args.operation](root, args.directory)
    except LearningPolicyConflict:
        result = {"problem": "learning_policy_conflict"}
    except MembershipOperatorConflict:
        result = {"problem": "membership_operator_conflict"}
    except (ValueError, KernelError, sqlite3.DatabaseError) as error:
        if isinstance(error, sqlite3.OperationalError) and getattr(error, "sqlite_errorcode", None) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
            parser.exit(1, f"DSH project {args.operation} failed: {error}\n")
        result = {"problem": "needs_attention"}
    except OSError as error:
        parser.exit(1, f"DSH project {args.operation} failed: {error}\n")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
