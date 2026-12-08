"""Implementation of the controlled test-store replacement CLI (G9).

This module lives in the headless consumer layer so it may wire the
application-layer recovery authorization; see
:mod:`project_kernel.evidence.recover` for the documented ``python -m`` entry
point and the config contract.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from ...application.recovery_authorization import authorize_restore
from ...contracts.dto import ResolvedScope
from ...contracts.errors import KernelError
from ...data.identity.registry import _reject_reparse_path
from ...evidence import ArtifactStorage
from ...evidence.recovery import ControlledStoreRecovery
from ...evidence.recovery import ControlledStoreRestoreTarget as _Target
from ...mode_policy import ModePolicy

_REQUIRED = (
    "live_path",
    "project_id",
    "store_id",
    "backup_root",
    "audit_root",
    "artifact_root",
    "principal",
    "action",
    "idempotency_key",
    "payload",
)
_OPTIONAL = ("target_id",)


def _absolute_dir(value: Any, label: str) -> Path:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty absolute path string")
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"{label} must be an absolute path")
    return path


def run(config: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(config, dict):
        raise ValueError("recovery config must be an object")
    unknown = set(config) - set(_REQUIRED) - set(_OPTIONAL)
    missing = set(_REQUIRED) - set(config)
    if unknown or missing:
        raise ValueError(
            f"recovery config mismatch; missing={sorted(missing)} unknown={sorted(unknown)}"
        )
    action = config["action"]
    if action not in ("apply", "reconcile"):
        raise ValueError("action must be 'apply' or 'reconcile'")
    payload = config["payload"]
    if not isinstance(payload, dict):
        raise ValueError("payload must be the approved restore payload object")
    if not {"restore_plan_ref", "human_decision_ref"} <= payload.keys():
        raise ValueError("payload must include restore_plan_ref and human_decision_ref")
    target_id = config.get("target_id", config["store_id"])
    if "target_id" in config and (not isinstance(target_id, str) or not target_id.strip()):
        raise ValueError("target_id must be a non-empty string")
    # The controlled replacement is a test-scope maintenance tool by design;
    # production disaster recovery needs its own audited procedure.
    scope = ResolvedScope(
        project_id=config["project_id"],
        store_id=config["store_id"],
        principal_id=config["principal"],
        capabilities=("project.admin",),
        mode="test",
    )
    if not ModePolicy.allows_offline_store_replace(scope.mode):
        raise ValueError("controlled recovery is test-mode only")
    live_path = _absolute_dir(config["live_path"], "live_path")
    _reject_reparse_path(live_path)
    recovery = ControlledStoreRecovery(
        _Target(live_path=live_path, target_id=target_id),
        project_id=config["project_id"],
        store_id=config["store_id"],
        backup_root=_absolute_dir(config["backup_root"], "backup_root"),
        audit_root=_absolute_dir(config["audit_root"], "audit_root"),
        artifact_storage=ArtifactStorage(_absolute_dir(config["artifact_root"], "artifact_root")),
        authorize_restore=authorize_restore,
    )
    if action == "apply":
        return dict(recovery.apply(scope, payload, config["idempotency_key"]))
    return dict(recovery.reconcile(scope, payload, config["idempotency_key"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m project_kernel.evidence.recover",
        description="Controlled offline test-store replacement (test mode only)",
    )
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        receipt = run(config)
    except (ValueError, OSError, KernelError) as exc:
        print(json.dumps({"status": "failed", "error": str(exc)}, ensure_ascii=False))
        return 1
    print(json.dumps(receipt, ensure_ascii=False, indent=2))
    return 0 if receipt.get("status") == "succeeded" else 2
