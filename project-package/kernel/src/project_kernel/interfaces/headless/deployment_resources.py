"""Explicit launcher-owned technical resources and read-only host discovery.

This is a deployment seam, not a machine RPC or an approval source. Target
provisioning never creates business records or performs an external delivery.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from pathlib import Path

from ...application.security import require_scope
from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import CommandContext, ResolvedScope
from ...contracts.enums import Mode
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.queries.service import QueryService
from ...data.store.uow import UnitOfWork

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_DEFAULT_TARGET = "deployment-bundle-target"
_RESOURCE_FIELDS = {
    "execution_root": ("path", "task_ref", "strategy_id", "parent_ref"),
    "recipe": ("kind", "title"),
    "budget": ("max_attempts", "max_wall_seconds", "max_input_tokens", "max_output_tokens"),
    "network_policy": ("network", "allowed_hosts", "blocked_hosts"),
    "delivery_target": ("method", "sink_id", "exports_root", "mode"),
}


def _resource_details(kind, body):
    """Project typed detail leaves; an allowed parent is not a nested allowlist."""
    details = {}
    gaps = []
    ref_keys = {"project_id", "object_type", "object_id", "revision_id"}
    for key in _RESOURCE_FIELDS[kind]:
        if key not in body:
            continue
        value = body[key]
        if key in {"task_ref", "parent_ref"}:
            if not isinstance(value, Mapping) or not ref_keys <= value.keys() or any(
                    not isinstance(value[name], str) or not _ID.fullmatch(value[name]) for name in ref_keys):
                gaps.append({"field": key, "reason": "invalid_reference_detail"})
                continue
            projected = {name: value[name] for name in sorted(ref_keys)}
            if "digest" in value:
                if isinstance(value["digest"], str) and re.fullmatch(r"[0-9a-f]{64}", value["digest"]):
                    projected["digest"] = value["digest"]
                else:
                    gaps.append({"field": key, "reason": "invalid_digest_detail"})
            if set(value) - ref_keys - {"digest"}:
                gaps.append({"field": key, "reason": "nested_fields_not_exposed"})
            details[key] = projected
        elif key in {"allowed_hosts", "blocked_hosts"}:
            if (isinstance(value, list) and len(value) <= 100
                    and all(isinstance(item, str) and len(item) <= 512 for item in value)):
                details[key] = list(value)
            else:
                gaps.append({"field": key, "reason": "invalid_host_list_detail"})
        elif kind == "budget":
            if ((type(value) is int and value >= 0)
                    or (type(value) is float and math.isfinite(value) and value >= 0)
                    or (isinstance(value, str) and re.fullmatch(r"[0-9]{1,32}", value))):
                details[key] = value
            else:
                gaps.append({"field": key, "reason": "invalid_budget_detail"})
        elif isinstance(value, str) and len(value) <= 4096:
            details[key] = value
        else:
            gaps.append({"field": key, "reason": "invalid_scalar_detail"})
    return details, gaps


def delivery_configuration(value, mode: Mode) -> dict:
    """Validate the backward-compatible bundle configuration without writing."""
    required = {"kind", "exports_root"}
    allowed = required | {"provision_target", "target_id"}
    if not isinstance(value, dict) or not required <= value.keys() or set(value) - allowed or value["kind"] != "bundle":
        raise ValueError("delivery requires bundle kind/exports_root; optional provision_target and target_id")
    root = value["exports_root"]
    if not isinstance(root, str) or not root or not Path(root).is_absolute():
        raise ValueError("delivery.exports_root must be an absolute path string")
    enabled = value.get("provision_target", False)
    if type(enabled) is not bool:
        raise ValueError("delivery.provision_target must be a boolean")
    target_id = value.get("target_id", _DEFAULT_TARGET)
    if not isinstance(target_id, str) or not _ID.fullmatch(target_id):
        raise ValueError("delivery.target_id must be a bounded object identifier")
    if enabled and mode != Mode.TEST:
        raise ValueError("delivery target provisioning is supported only in explicit test mode")
    return {"kind": "bundle", "exports_root": str(Path(root).resolve()),
            "provision_target": enabled, "target_id": target_id}


def _target_body(settings, mode):
    return {"method": "bundle", "sink_id": "exports", "exports_root": settings["exports_root"],
            "mode": mode.value}


def _current(store, kind, object_id):
    head = store.get_head(kind, object_id, "current")
    if head is None:
        return None
    ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
    row = store.get_revision(ref)
    if row is None:
        raise KernelError(stale_revision("deployment resource current revision is missing"))
    return {**ref.to_dict(), "digest": row["digest"]}, row["payload"]


def provision_delivery_target(store, scope: ResolvedScope, config: Mapping, provider) -> dict | None:
    """Publish only an explicitly selected configured test target via a UoW.

    A matching existing target is reused without a new transaction. A changed
    destination is refused, including on restart; this entry cannot retarget a
    previously referenced resource or fabricate a human decision.
    """
    if config.get("delivery") is None:
        return None
    mode = Mode(scope.mode)
    settings = delivery_configuration(config["delivery"], mode)
    if not settings["provision_target"]:
        return None
    require_scope(store, scope, "design.write")
    body = _target_body(settings, mode)
    if provider is None or not provider.target_matches(body, scope_mode=mode.value):
        raise KernelError(invalid_input("delivery target differs from the configured provider sink/root"))
    target_id = settings["target_id"]

    def existing():
        saved = _current(store, "delivery_target", target_id)
        if saved is not None and saved[1] != body:
            raise KernelError(stale_revision("deployment delivery target differs; select a new target_id"))
        if saved is None and store.revision_payloads("delivery_target", target_id):
            raise KernelError(stale_revision("deployment delivery target has history without a current head"))
        return saved

    saved = existing()
    if saved is not None:
        return saved[0]
    digest = sha256_digest({"target_id": target_id, "payload": body})
    key = "deployment-target-" + digest
    ctx = CommandContext(scope, key, key, digest)

    def write(handles):
        saved = existing()
        if saved is not None:
            handles.outcome.object_refs = (ObjectRef.from_dict(saved[0]),)
            return
        ref = handles.records.append_revision("delivery_target", target_id, body, "delivery_target.v1")
        handles.records.publish_head(ref, "current", "0")
        handles.audit("host.delivery_target.provisioned", {
            "source": "explicit-trusted-deployment-config", "target_ref": ref.to_dict(),
            "target_digest": sha256_digest(body),
        }, object_refs=[ref.to_dict()])
        handles.outcome.object_refs = (ref,)

    receipt = UnitOfWork(store, ctx, "host.delivery_target.provision").execute(write)
    if receipt.status == "rejected":
        raise KernelError(receipt.error)
    saved = existing()
    if saved is None:
        raise KernelError(stale_revision("deployment target publication has no matching current head"))
    return saved[0]


def describe_host_deployment(store, scope: ResolvedScope, config: Mapping, *, limit=100) -> dict:
    """Read bounded technical refs/roots; never return credentials or prompts."""
    require_scope(store, scope, "project.read")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("host discovery limit must be between 1 and 100")
    mode = Mode(scope.mode)
    settings = delivery_configuration(config["delivery"], mode) if config.get("delivery") is not None else None
    with QueryService(store)._read_tx():
        watermark = str(store.next_commit_seq() - 1)
        items = []
        detail_gaps = []
        total = 0
        for kind in _RESOURCE_FIELDS:
            ids = store.current_head_ids(kind)
            total += len(ids)
            for object_id in ids:
                if len(items) >= limit:
                    break
                saved = _current(store, kind, object_id)
                if saved is not None:
                    ref, body = saved
                    details, gaps = _resource_details(kind, body)
                    items.append({"kind": kind, "object_ref": ref,
                                  "details": details})
                    detail_gaps.extend({"object_ref": ref, **gap} for gap in gaps)
        target = _current(store, "delivery_target", settings["target_id"]) if settings else None
        target_matches = target is not None and target[1] == _target_body(settings, mode)
        delivery = {"configured": settings is not None, "state": "not_configured", "target_ref": None}
        if settings:
            delivery.update(state="available" if target_matches else "missing" if target is None else "configuration_mismatch",
                            target_id=settings["target_id"], exports_root=settings["exports_root"], sink_id="exports",
                            target_ref=target[0] if target_matches else None)
        executor = config.get("executor")
        execution_flow = config.get("execution_flow")
        raw_execution = executor if executor is not None else execution_flow
        managed_worker = execution_flow.get("managed_worker") if execution_flow is not None else None
        entrypoint = ("attempt.start" if executor is not None else "execution_flow.dispatch.send" if managed_worker
                      else "execution_flow.host.consume" if execution_flow is not None else None)
        return {"schema": "headless-deployment/1", "project_id": store.project_id,
                "store_id": store.store_id, "mode": mode.value, "as_of_seq": watermark,
                "artifact_root": str(Path(config["artifact_root"]).resolve()) if config.get("artifact_root") else None,
                "delivery": delivery,
                "execution": {"configured": raw_execution is not None,
                              "entrypoint": entrypoint,
                              "kind": raw_execution.get("kind") if isinstance(raw_execution, Mapping) else None,
                              "strategies": list(raw_execution.get("strategies", [])) if isinstance(raw_execution, Mapping) else [],
                              **({"worker_principal": managed_worker} if managed_worker else {}),
                              **({"preflight": execution_flow["preflight"]} if execution_flow and "preflight" in execution_flow else {}),
                              "scope_paths": "canonical relative literal paths or directory/** subtrees; absolute paths are unsupported by the scoped DSH provider"},
                "environment": {"configured": config.get("environment") is not None},
                "resources": items, "coverage": {"limit": limit, "total": total,
                    "truncated": total > len(items), "state": "partial" if total > len(items) or detail_gaps else "complete",
                    **({"detail_gaps": detail_gaps} if detail_gaps else {})},
                "authority": "read-only deployment metadata; grants no capabilities or human authority"}
