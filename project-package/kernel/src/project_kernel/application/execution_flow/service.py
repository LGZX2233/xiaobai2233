"""Append-only persistence and exact-reference checks for flow contracts."""

from __future__ import annotations

import json
import re
from dataclasses import replace
from typing import Any, Mapping

from jsonschema import ValidationError

from ...contracts import ObjectRef
from ...contracts.dto import CommandContext, CommandReceipt, ResolvedScope
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    invalid_input,
    reference_not_found,
    scope_mismatch,
    stale_revision,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ..security import require_scope
from .contracts import CONTRACT_KINDS, exact_refs, validate_contract

SCHEMA = "execution_flow.v0.1.0"


class ExecutionFlowContractService:
    def __init__(self, store):
        self.store = store

    def _validate_refs(self, payload: Mapping[str, Any]) -> None:
        for raw in exact_refs(payload):
            if raw["project_id"] != self.store.project_id:
                raise KernelError(scope_mismatch("contract reference belongs to another project"))
            ref = ObjectRef(raw["project_id"], raw["object_type"], raw["object_id"], raw["revision_id"])
            row = self.store.get_revision(ref)
            if row is None:
                raise KernelError(reference_not_found("contract exact reference does not exist"))
            if row["digest"] != raw["digest"]:
                raise KernelError(artifact_digest_mismatch("contract reference digest differs from the stored revision"))

    def save(
        self,
        ctx: CommandContext,
        kind: str,
        payload: Mapping[str, Any],
        *,
        expected_head_version: str,
    ) -> CommandReceipt:
        require_scope(self.store, ctx.scope, "execution_flow.contract.write")
        try:
            body = validate_contract(kind, payload)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input(f"invalid {kind} contract: {exc.message if isinstance(exc, ValidationError) else exc}")) from exc
        if body["scope"]["project_id"] != self.store.project_id:
            raise KernelError(scope_mismatch("contract scope belongs to another project"))
        if not isinstance(expected_head_version, str) or not re.fullmatch(r"[0-9]+", expected_head_version):
            raise KernelError(invalid_input("expected_head_version must be a non-negative decimal string"))
        self._validate_refs(body)
        expected_kind, identity_field, object_type = CONTRACT_KINDS[kind]
        object_id = body[identity_field]

        def write(handles):
            if body["scope"]["project_id"] != self.store.project_id:
                raise KernelError(scope_mismatch("contract scope belongs to another project"))
            self._validate_refs(body)
            if kind == "handoff":
                baseline = body["baseline_ref"]
                self.assert_baseline_current(ObjectRef(
                    baseline["project_id"], baseline["object_type"], baseline["object_id"], baseline["revision_id"]
                ))
            head = self.store.get_head(object_type, object_id, "current")
            actual = str(head["head_version"]) if head else "0"
            if actual != expected_head_version:
                raise KernelError(stale_revision(f"expected head_version {expected_head_version}, actual {actual}"))
            previous = None
            if head:
                previous = ObjectRef(self.store.project_id, object_type, object_id, head["revision_id"])
            ref = handles.records.append_revision(object_type, object_id, body, SCHEMA, previous)
            handles.records.publish_head(ref, "current", expected_head_version)
            handles.outcome.object_refs = (ref,)
            handles.outcome.operation_id = object_id
            handles.audit("execution_flow.contract_saved", {"kind": expected_kind, "schema_version": SCHEMA}, object_refs=[ref.to_dict()])

        return UnitOfWork(self.store, ctx, f"execution_flow.contract.{kind}.save").execute(write)

    def read(self, scope: ResolvedScope, ref: ObjectRef) -> dict[str, Any]:
        require_scope(self.store, scope, "project.read")
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("contract reference belongs to another project"))
        row = self.store.get_revision(ref)
        kind = next(
            (kind for kind, (_label, _field, object_type) in CONTRACT_KINDS.items()
             if ref.object_type == object_type),
            None,
        )
        if row is None or kind is None or row["payload_schema"] != SCHEMA:
            raise KernelError(reference_not_found("execution-flow contract revision not found"))
        try:
            payload = validate_contract(kind, row["payload"])
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input("stored execution-flow contract is invalid")) from exc
        row["payload"] = payload
        return {"object_ref": ref.to_dict(), **row}

    def task_has_packet(self, raw: Mapping[str, Any]) -> bool:
        pinned = ObjectRef.from_dict(raw)
        head = self.store.get_head("task", pinned.object_id, "current")
        if head is None:
            return False
        row = self.store.get_revision(ObjectRef(pinned.project_id, "task", pinned.object_id, head["revision_id"]))
        return bool(row and row["payload"].get("packet_ref"))

    def _task_parent(self, ref):
        row = self.store.conn.execute(
            "SELECT parent_ref FROM revision WHERE project_id=? AND type='task' AND object_id=? AND revision_id=?",
            (ref.project_id, ref.object_id, ref.revision_id),
        ).fetchone()
        parent = json.loads(row[0]) if row and row[0] else None
        if not isinstance(parent, Mapping):
            return None
        parent = ObjectRef.from_dict(parent)
        return parent if (parent.project_id, parent.object_type, parent.object_id) == (ref.project_id, "task", ref.object_id) else None

    def assert_dispatch_draft_basis(self, raw):
        """An unconfirmed packet can inherit only the task's own draft phase write."""
        pinned = ObjectRef.from_dict(raw)
        head = self.store.get_head("task", pinned.object_id, "current")
        if head is not None and head["revision_id"] == pinned.revision_id:
            return
        basis = self.store.get_revision(pinned)
        live = ObjectRef(pinned.project_id, "task", pinned.object_id, head["revision_id"]) if head else None
        observed = self.store.get_revision(live) if live else None
        if basis and observed and self._task_parent(live) == pinned:
            before, after = basis["payload"], observed["payload"]
            transition = flow.task_transition(before["phase"], "dispatch.draft")
            if (not isinstance(transition, flow.Rejection) and transition.changed
                    and {**before, "phase": transition.to_state} == after
                    and self.store.head_as_of("task", pinned.object_id, "current", observed["commit_seq"] - 1) == pinned.revision_id):
                return
        raise KernelError(stale_revision("dispatch draft no longer has the same task basis"))

    def _assert_packet_task_lineage(self, pinned, head, original, packet_ref, pointer, head_version):
        packet = ObjectRef.from_dict(packet_ref)
        packet_head = self.store.get_head("execution_packet", packet.object_id, "current")
        packet_row = self.store.get_revision(packet)
        if (packet.project_id != pinned.project_id or packet.object_type != "execution_packet"
                or not packet_head or packet_head["revision_id"] != packet.revision_id or not packet_row
                or packet_row["payload"].get("task_ref") != pinned.to_dict() or packet_row["payload"].get("revoked")):
            raise KernelError(stale_revision("execution packet no longer pins the current task basis"))
        if head_version is not None and not self.store.conn.execute(
            "SELECT 1 FROM head_history WHERE project_id=? AND type='task' AND object_id=? "
            "AND pointer_name=? AND revision_id=? AND head_version=? AND head_version<=?",
            (pinned.project_id, pinned.object_id, pointer, pinned.revision_id, head_version, head["head_version"]),
        ).fetchone():
            raise KernelError(stale_revision("task watermark does not describe its historical head"))

        ref = ObjectRef(pinned.project_id, "task", pinned.object_id, head["revision_id"])
        row = self.store.get_revision(ref)
        if row is None or row["payload"].get("packet_ref") != packet.to_dict():
            raise KernelError(stale_revision("current task is bound to a different execution packet"))
        decisive = {key: value for key, value in original["payload"].items() if key not in {"phase", "packet_ref"}}
        while ref != pinned:
            parent = self._task_parent(ref)
            previous = self.store.get_revision(parent) if parent is not None else None
            child_body = row["payload"]
            if (previous is None or previous["commit_seq"] >= row["commit_seq"]
                    or self.store.head_as_of("task", ref.object_id, pointer, row["commit_seq"] - 1) != parent.revision_id
                    or self.store.head_as_of("task", ref.object_id, pointer, row["commit_seq"]) != ref.revision_id
                    or {key: value for key, value in child_body.items() if key not in {"phase", "packet_ref"}} != decisive):
                raise KernelError(stale_revision("task basis changed or its phase parent is unproven"))
            parent_body = previous["payload"]
            old_phase, new_phase = parent_body["phase"], child_body["phase"]
            if parent_body.get("packet_ref") != child_body.get("packet_ref"):
                transition = flow.task_transition(old_phase, "dispatch.confirm")
                published = self.store.conn.execute(
                    "SELECT 1 FROM head_history WHERE project_id=? AND type='execution_packet' "
                    "AND object_id=? AND pointer_name='current' AND revision_id=? AND commit_seq=?",
                    (packet.project_id, packet.object_id, packet.revision_id, row["commit_seq"]),
                ).fetchone()
                valid = (child_body.get("packet_ref") == packet.to_dict() and published is not None
                         and not isinstance(transition, flow.Rejection) and transition.to_state == new_phase)
            else:
                valid = old_phase == new_phase or new_phase in flow._TASK_TRANSITIONS.get(old_phase, {}).values()
            if not valid:
                raise KernelError(stale_revision("task lineage contains an unproven dispatch or phase change"))
            ref, row = parent, previous

    def assert_task_phase_lineage(self, raw: Mapping[str, Any], pointer: str = "current", *,
                                  packet_ref=None, head_version=None) -> None:
        """Allow only known lifecycle phases along the pinned task's parent chain."""
        pinned = ObjectRef.from_dict(raw)
        if pinned.object_type != "task" or pinned.project_id != self.store.project_id:
            raise KernelError(invalid_input("phase lineage requires a local task reference"))
        original = self.store.get_revision(pinned)
        head = self.store.get_head("task", pinned.object_id, pointer)
        if original is None or head is None:
            raise KernelError(stale_revision("pinned task or current task disappeared"))
        if packet_ref is not None and self.task_has_packet(raw):
            self._assert_packet_task_lineage(pinned, head, original, packet_ref, pointer, head_version)
            return
        decisive = {key: value for key, value in original["payload"].items() if key != "phase"}
        phases = {"dispatch_ready", "executing", "verifying", "delivery_ready", "approval_pending", "delivering", "closed"}
        revision_id = head["revision_id"]
        seen = set()
        while revision_id not in seen:
            seen.add(revision_id)
            row = self.store.get_revision(ObjectRef(self.store.project_id, "task", pinned.object_id, revision_id))
            if row is None or ({key: value for key, value in row["payload"].items() if key != "phase"} != decisive
                    or row["payload"].get("phase") not in phases):
                raise KernelError(stale_revision("decisive task fields or lifecycle phase drifted"))
            if revision_id == pinned.revision_id:
                return
            parent = self._task_parent(ObjectRef(pinned.project_id, "task", pinned.object_id, revision_id))
            if parent is None:
                break
            revision_id = parent.revision_id
        raise KernelError(stale_revision("current task does not descend from pinned revision"))

    def assert_baseline_current(self, ref: ObjectRef, *, lifecycle_task_ref: ObjectRef | None = None,
                                lifecycle_packet_ref=None) -> dict[str, Any]:
        """Reject drift from any captured current-head watermark."""
        if ref.project_id != self.store.project_id or ref.object_type != "execution_flow_baseline":
            raise KernelError(invalid_input("baseline_ref must identify a local execution-flow baseline"))
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(reference_not_found("baseline revision not found"))
        body = row["payload"]
        baseline_head = self.store.get_head(ref.object_type, ref.object_id, "current")
        if baseline_head is None or baseline_head["revision_id"] != ref.revision_id:
            raise KernelError(replace(stale_revision("baseline revision was superseded; replan_required"),
                                      related_refs=(ref,)))
        for watermark in body["watermarks"]:
            raw = watermark["ref"]
            if lifecycle_task_ref is not None and ObjectRef.from_dict(raw) == lifecycle_task_ref:
                try:
                    self.assert_task_phase_lineage(raw, watermark["pointer"], packet_ref=lifecycle_packet_ref,
                                                   head_version=watermark["head_version"])
                except KernelError as exc:
                    raise KernelError(replace(exc.error, related_refs=(lifecycle_task_ref,))) from exc
                continue
            current = self.store.get_head(raw["object_type"], raw["object_id"], watermark["pointer"])
            if (
                current is None
                or current["revision_id"] != raw["revision_id"]
                or str(current["head_version"]) != watermark["head_version"]
            ):
                source = ObjectRef.from_dict(raw)
                error = stale_revision(f"baseline source head drifted; replan_required ({source.object_type}/{source.object_id})")
                raise KernelError(replace(error, related_refs=(source,)))
        return body
