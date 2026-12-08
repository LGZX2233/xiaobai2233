"""Shared primitives for the P04 delivery application services.

Owns the capability/action constants, the delivery-owned clock/id/error helpers
and ``DeliveryBase`` -- the read, guard and task-phase plumbing that every
delivery command mixin inherits. No phase-specific delivery behavior lives here.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from ...contracts import DeliveryState, sha256_digest
from ...contracts.dto import CommandContext, ObjectRef
from ...contracts.errors import (
    BlockError,
    KernelError,
    human_identity_unavailable,
    invalid_input,
    reference_not_found,
    scope_mismatch,
)
from ...domain import flow
from ..security import require_scope

CAP_VERIFICATION = "verification.review"
CAP_APPROVAL = "approval.decide"
CAP_DELIVERY = "delivery.apply"
CAP_DISPATCH = "dispatch.confirm"

#: action -> (required subject_kind, required capability) for `decision.record`
#: (design 04 §9). There is deliberately no catch-all "human may decide anything"
#: permission, and a delivery approval never substitutes for these decisions.
DECISION_ACTIONS: dict[str, tuple[str, str]] = {
    "restore.apply": ("restore_plan", "project.admin"),
    "knowledge.promote": ("knowledge_promotion", "knowledge.share"),
    "dataset.export": ("dataset_export", "dataset.export"),
}

_TERMINAL_DELIVERY = (DeliveryState.APPLIED.value, DeliveryState.FAILED.value)

__all__ = [
    "CAP_APPROVAL",
    "CAP_DELIVERY",
    "CAP_DISPATCH",
    "CAP_VERIFICATION",
    "DECISION_ACTIONS",
    "DeliveryBase",
]


def _new_id(kind: str) -> str:
    return f"{kind}-{uuid.uuid4().hex[:12]}"


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _snapshot_changed(message: str) -> BlockError:
    """SNAPSHOT_CHANGED with a specific reason (the catalog helper has no message)."""
    return BlockError(
        "SNAPSHOT_CHANGED",
        message,
        category="conflict",
        recovery_action="re-request the approval for a new snapshot",
    )


def _utc_in(seconds: int) -> str:
    return (
        (datetime.now(timezone.utc) + timedelta(seconds=seconds))
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _parse_ts(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _expired_at(value: str | None) -> bool:
    if not value:
        return False
    return _parse_ts(value) <= datetime.now(timezone.utc)


class DeliveryBase:
    """Reads, guards and task-phase plumbing shared by all delivery mixins."""

    def _head_payload(
        self, object_type: str, object_id: str
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        head = self.store.get_head(object_type, object_id, "current")
        if head is None:
            return None, None
        rev = self.store.get_revision(
            ObjectRef(self.store.project_id, object_type, object_id, head["revision_id"])
        )
        return (rev["payload"] if rev else None), head

    def _head_status(self, object_type: str, object_id: str) -> str | None:
        payload, _ = self._head_payload(object_type, object_id)
        return payload.get("status") if payload else None

    def _snapshot(self, snapshot_id: str) -> dict[str, Any] | None:
        payload, _ = self._head_payload("delivery_snapshot", snapshot_id)
        return payload

    def _approval_heads(self) -> list[str]:
        return self.store.current_head_ids("approval")

    def _delivery_heads(self) -> list[str]:
        return self.store.current_head_ids("delivery")

    def _attempt_heads(self) -> list[str]:
        return self.store.current_head_ids("attempt")

    def _require(self, capability: str, ctx: CommandContext) -> None:
        require_scope(self.store, ctx.scope, capability)

    @staticmethod
    def _require_human(is_human: bool) -> None:
        if not is_human:
            raise KernelError(human_identity_unavailable())

    @staticmethod
    def _derive(ctx: CommandContext, suffix: str, payload: Any) -> CommandContext:
        """A distinct idempotency key for an internal sub-step.

        Reusing the caller's key for several UnitOfWork calls would make the
        second call return the first receipt instead of executing.
        """
        return CommandContext(
            scope=ctx.scope,
            command_id="cmd-" + uuid.uuid4().hex[:12],
            idempotency_key=f"{ctx.idempotency_key}:{suffix}",
            input_hash=sha256_digest({"step": suffix, "payload": payload}),
        )

    def _advance_task(
        self, h, ctx: CommandContext, task_ref: Mapping[str, Any] | None, command: str
    ) -> None:
        if not task_ref:
            return
        object_id = task_ref.get("object_id")
        if not object_id:
            return
        self._advance_task_id(h, object_id, command, strict=True)

    def _advance_task_id(self, h, task_id: str, command: str, *, strict: bool) -> bool:
        payload, head = self._head_payload("task", task_id)
        if payload is None or head is None:
            return False
        if head["updated_seq"] == h.records.commit_seq:
            # this transaction already published a task revision (head_history has
            # one row per pointer per commit_seq)
            return False
        start_phase = payload.get("phase")
        phase = start_phase
        target: str | None = None
        facts: dict[str, bool] | None = None
        for _ in range(6):
            transition = flow.task_transition(phase, command)
            if not isinstance(transition, flow.Rejection):
                target = transition.to_state
                break
            # the task phase index can lag behind facts other services already
            # persisted; catch up only
            # along a legal, fact-backed path -- never a generic setStatus
            if facts is None:
                facts = self._task_facts(task_id)
            if phase == "dispatch_ready" and facts["attempt"]:
                phase = "executing"
            elif phase == "executing" and facts["verification"]:
                phase = "verifying"
            else:
                # delivery_ready is a real selection decision, never inferred
                break
        if target is None:
            if strict:
                raise KernelError(flow.task_transition(start_phase, command).error)
            return False
        if target == start_phase:
            return False
        parent = ObjectRef(self.store.project_id, "task", task_id, head["revision_id"])
        new = h.records.append_revision("task", task_id, {**payload, "phase": target}, "task.v1", parent_ref=parent)
        h.records.publish_head(new, "current", expected_head_version=str(head["head_version"]))
        return True

    def _task_facts(self, task_id: str) -> dict[str, bool]:
        attempts: set[str] = set()
        for attempt_id in self._attempt_heads():
            for row in self.store.revision_payloads("attempt", attempt_id):
                ref = row["payload"].get("task_ref")
                if isinstance(ref, Mapping) and ref.get("object_id") == task_id:
                    attempts.add(attempt_id)
                    break
        verification = False
        if attempts:
            for row in self.store.revision_payloads("verification"):
                payload = row["payload"]
                if (payload.get("attempt_ref") or {}).get("object_id") in attempts:
                    verification = True
                    break
        return {"attempt": bool(attempts), "verification": verification}

    def _exact_revision(self, raw: Mapping[str, Any], *, kind: str | None = None) -> dict[str, Any]:
        ref = ObjectRef.from_dict(raw)
        self._in_project(ref, "snapshot reference")
        if kind is not None and ref.object_type != kind:
            raise KernelError(invalid_input(f"expected {kind} revision"))
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(
                reference_not_found(
                    f"{ref.object_type}/{ref.object_id}@{ref.revision_id} not found"
                )
            )
        return row

    @staticmethod
    def _same_object(left: Mapping[str, Any] | None, right: Mapping[str, Any]) -> bool:
        return left is not None and all(
            left.get(key) == right.get(key) for key in ("project_id", "object_type", "object_id")
        )

    def _in_project(self, ref: ObjectRef, what: str) -> None:
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch(f"{what} belongs to another project"))

    @staticmethod
    def _ref_dict(ref: Any) -> dict[str, Any]:
        if isinstance(ref, ObjectRef):
            return ref.to_dict()
        if isinstance(ref, Mapping):
            return dict(ref)
        return ref.to_dict()
