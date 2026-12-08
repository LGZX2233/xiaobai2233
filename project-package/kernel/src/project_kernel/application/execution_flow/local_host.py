"""Opt-in trusted in-process host; durable handoff is separate from execution."""

from __future__ import annotations

import logging
from collections.abc import Mapping

from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import CommandContext, ExpectedHead
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ..attempt.service import _scope_snapshot
from ..design.references import exact
from ..security import require_scope
from .dispatch import ExecutionFlowDispatchService, _ref_key
from .task_form import FORM_OBJECT_TYPE, BranchTaskFormService

_LOGGER = logging.getLogger(__name__)

_HANDOFF_TYPE = "execution_flow_host_handoff"
_HANDOFF_SCHEMA = "execution_flow.host_handoff.v0.1.0"
_DISPATCH_FIELDS = (
    "batch_id", "branch_id", "task_form_ref", "design_packet_ref", "baseline_ref",
    "acceptance_ref", "module_refs", "scope",
)


class TrustedLocalAttemptHost:
    """Identity comes from trusted configuration, never from a dispatch payload.

    This adapter proves only the configured local provider path. It is not an
    OS sandbox, an external conversation transport or a background recovery loop.
    """

    def __init__(self, store, attempts, *, host_id, provider_id, scope,
                 max_observation_transitions=8, consume_frozen_on_send=False, dispatch_bindings=None):
        require_scope(store, scope, "execution_flow.host.event")
        require_scope(store, scope, "attempt.execute")
        if attempts.store is not store or not scope.session_id:
            raise KernelError(invalid_input("local host requires the same store and a trusted session"))
        if attempts.executor is None or attempts.executor.capabilities().provider_id != provider_id:
            raise KernelError(invalid_input("local host provider differs from AttemptService"))
        if isinstance(max_observation_transitions, bool) or not isinstance(max_observation_transitions, int) or not 1 <= max_observation_transitions <= 64:
            raise KernelError(invalid_input("max_observation_transitions must be between 1 and 64"))
        self.max_observation_transitions = max_observation_transitions
        self.store, self.attempts, self.scope = store, attempts, scope
        self.host = {"host_id": host_id, "provider_id": provider_id}
        self.receipt = {**self.host, "session_id": scope.session_id}
        self.dispatch_bindings = dispatch_bindings
        self.consume_after_send = self._consume_frozen if consume_frozen_on_send else None
        self.ledger = ExecutionFlowDispatchService(
            store, trusted_host_principals={scope.principal_id: self.host},
        )

    def _context(self, key, body, *, expected_heads=()):
        return CommandContext(self.scope, "cmd-" + sha256_digest(key)[:24], key,
                              sha256_digest(body), expected_heads)

    def _target(self, target_principal):
        require_scope(self.store, self.scope, "execution_flow.host.event")
        if target_principal != self.scope.principal_id:
            raise KernelError(invalid_input("handoff targets another principal"))

    def query_send(self, *, idempotency_key, target_principal):
        """Read an existing receipt; absence never creates a handoff."""
        self._target(target_principal)
        body, _, _ = self.ledger._head(_HANDOFF_TYPE, "handoff-" + sha256_digest(idempotency_key)[:48])
        if body is None:
            return None
        if (body["send_key"] != idempotency_key or body["host"] != self.receipt
                or body["scope_digest"] != sha256_digest(_scope_snapshot(self.scope))):
            raise KernelError(invalid_input("persisted handoff differs from trusted host configuration"))
        return dict(body["host"])

    def send(self, body, *, idempotency_key, target_principal):
        self._target(target_principal)
        if not isinstance(body, Mapping) or set(body) != set(_DISPATCH_FIELDS):
            raise KernelError(invalid_input("invalid local handoff fields"))
        request = {name: body[name] for name in _DISPATCH_FIELDS}
        batch, _ = self.ledger._load_batch(request["batch_id"])
        branch, _, _ = self.ledger._load_branch(batch, request["branch_id"])
        if (branch["owner_principal"] != target_principal or branch["send_key"] != idempotency_key
                or any(branch[name] != request[name] for name in _DISPATCH_FIELDS)):
            raise KernelError(invalid_input("handoff differs from durable dispatch intent"))
        if branch["send_status"] not in {"pending", "sent", "unknown"}:
            raise KernelError(stale_revision("branch has no durable send intent"))
        record = {"send_key": idempotency_key, "request": request, "host": self.receipt,
                  "scope_digest": sha256_digest(_scope_snapshot(self.scope))}
        object_id = "handoff-" + sha256_digest(idempotency_key)[:48]

        def save(handles):
            ref = handles.records.append_revision(_HANDOFF_TYPE, object_id, record, _HANDOFF_SCHEMA)
            handles.records.publish_head(ref, "current", "0")
            handles.outcome.object_refs = (ref,)
            handles.audit("execution_flow.host_handoff", {"send_key": idempotency_key}, object_refs=[ref.to_dict()])

        receipt = UnitOfWork(
            self.store, self._context("host-handoff-" + sha256_digest(idempotency_key)[:48], record),
            "execution_flow.host_handoff",
        ).execute(save)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        return self.query_send(idempotency_key=idempotency_key, target_principal=target_principal)

    def _branch(self, dispatch, batch_id, branch_id):
        if dispatch.store is not self.store or dispatch.trusted_host_principals.get(self.scope.principal_id) != self.host:
            raise KernelError(invalid_input("dispatch service has a different trusted host binding"))
        batch, _ = dispatch._load_batch(batch_id)
        branch, head, ref = dispatch._load_branch(batch, branch_id)
        dispatch._verify_pinned(batch, branch, check_current=False)
        if branch["owner_principal"] != self.scope.principal_id or branch["binding"] is None:
            raise KernelError(invalid_input("local host does not own a sent branch"))
        if any(branch["binding"][key] != value for key, value in self.receipt.items()):
            raise KernelError(invalid_input("branch differs from trusted host/session"))
        self.query_send(idempotency_key=branch["send_key"], target_principal=self.scope.principal_id)
        handoff, _, _ = self.ledger._head(_HANDOFF_TYPE, "handoff-" + sha256_digest(branch["send_key"])[:48])
        if handoff is None or any(handoff["request"][key] != branch[key] for key in _DISPATCH_FIELDS):
            raise KernelError(invalid_input("branch has no matching durable host handoff"))
        return batch, branch, head, ref

    def consume(self, dispatch, batch_id, branch_id, payload):
        """Explicit host consumption after dispatch commits its session binding."""
        batch, branch, head, ref = self._branch(dispatch, batch_id, branch_id)
        if not branch.get("attempt_intent_ref"):
            ctx = self._context(
                "host-start-" + sha256_digest(branch["send_key"])[:48], payload,
                expected_heads=(ExpectedHead(ObjectRef.from_dict(ref), "current", str(head["head_version"])),),
            )
            receipt = dispatch.start_attempt(ctx, batch_id, branch_id, payload, attempts=self.attempts)
            if receipt.status == "rejected":
                raise KernelError(receipt.error)
        else:
            attempt, _, _ = dispatch._bound_attempt(batch, branch, self.host)
            if (set(payload) != {"packet_ref", "strategy_id", "execution_root_ref"}
                    or payload["strategy_id"] != attempt["strategy_id"]
                    or _ref_key(payload["packet_ref"]) != _ref_key(attempt["packet_ref"])
                    or _ref_key(payload["execution_root_ref"]) != _ref_key(attempt["execution_root_ref"])):
                raise KernelError(invalid_input("repeated consumption changes the bound attempt input"))
        return self.observe(dispatch, batch_id, branch_id)

    def _consume_frozen(self, dispatch, batch_id, branch_id):
        """Use only the committed, typed handoff on the original send call."""
        try:
            _, branch, _, _ = self._branch(dispatch, batch_id, branch_id)
            raw = branch["task_form_ref"]
            if raw["object_type"] != FORM_OBJECT_TYPE:
                return
            form = BranchTaskFormService(self.store).validated_exact_payload(
                raw, require_current=True, allow_task_phase_lineage=True,
            )
            execution = form["execution_contract"]
            payload = {"batch_id": batch_id, "branch_id": branch_id,
                       "packet_ref": form["design_packet_ref"],
                       "strategy_id": execution["strategy_id"],
                       "execution_root_ref": execution["execution_root_ref"]}
            key = "host-consume-" + sha256_digest(branch["send_key"])[:48]
            # consume_command performs the regular trusted session and binding checks.
            ctx = self._context(key, payload)
            dispatch.consume_command(ctx, payload)
        except (KernelError, ValueError, OSError) as exc:
            # The send is already durable. Readers must observe the branch and
            # original attempt, if any. No replay path invokes this callback.
            _LOGGER.warning("Managed branch %s consumption did not complete (%s)",
                            branch_id, type(exc).__name__)

    def cancel(self, body, *, idempotency_key, target_principal):
        self._target(target_principal)
        batch, branch, _, _ = self._branch(self.ledger, body["batch_id"], body["branch_id"])
        if (branch["send_key"] != body["send_key"] or branch["cancel_delivery"] != "requested"
                or branch["cancel_status"] not in {"pending", "unknown"}
                or body.get("attempt_intent_ref") != branch.get("attempt_intent_ref")
                or not isinstance(body.get("binding"), Mapping)
                or any(body["binding"].get(key) != value for key, value in self.receipt.items())):
            raise KernelError(invalid_input("cancellation differs from durable host intent"))
        attempt, current_ref, _ = self.ledger._bound_attempt(batch, branch, self.host)
        if flow.attempt_is_terminal(attempt["status"]):
            return {"attempt_ref": current_ref, "status": attempt["status"]}
        payload = {"attempt_ref": ObjectRef.from_dict(current_ref).to_dict(), "reason": "dispatch cancellation"}
        # Stable input uses the immutable intent; the command payload can refer to
        # the latest exact revision without changing replay identity.
        ctx = self._context(idempotency_key, {"attempt_intent_ref": branch["attempt_intent_ref"], "reason": payload["reason"]})
        return self.attempts.attempt_cancel(ctx, payload)

    def observe(self, dispatch, batch_id, branch_id):
        """Project durable attempt facts into host events without provider calls."""
        for _ in range(self.max_observation_transitions):
            batch, branch, head, ref = self._branch(dispatch, batch_id, branch_id)
            if branch["status"] in {"settled", "cancelled", "rejected", "failed", "timeout", "unknown"}:
                return {"object_ref": ref, "payload": branch}
            if not branch.get("attempt_intent_ref"):
                return {"object_ref": ref, "payload": branch}
            attempt, _, _ = dispatch._bound_attempt(batch, branch, self.host)
            extra = {}
            if branch["status"] == "sent":
                kind = "acknowledged"
                root_ref, root_row = exact(self.store, attempt["execution_root_ref"], "execution_root")
                extra = {"attempt_ref": branch["attempt_intent_ref"],
                         "execution_root_ref": {**root_ref.to_dict(), "digest": root_row["digest"]}}
            elif attempt["status"] == "cancelled" and branch["cancel_status"] in {"pending", "unknown"}:
                kind = "cancelled"
            elif flow.attempt_is_terminal(attempt["status"]):
                kind = "settled" if branch["status"] == "collecting" else "collecting"
            elif branch["cancel_status"] == "pending":
                kind = "cancel_unknown"
            elif attempt["status"] == "running" and branch["status"] == "acknowledged":
                kind = "running"
            else:
                return {"object_ref": ref, "payload": branch}
            sequence = branch["last_sequence"] + 1
            token = sha256_digest({"send_key": branch["send_key"], "kind": kind, "sequence": sequence})[:40]
            event = {"event_id": "host-event-" + token, "idempotency_key": "host-event-" + token,
                     "sequence": sequence, "event_type": kind, **extra}
            ctx = self._context(event["idempotency_key"], event, expected_heads=(
                ExpectedHead(ObjectRef.from_dict(ref), "current", str(head["head_version"])),
            ))
            receipt = dispatch.record_host_event(ctx, batch_id, branch_id, event)
            if receipt.status == "rejected":
                raise KernelError(receipt.error)
        raise KernelError(stale_revision("host observation did not converge within its transition bound"))

    def reconcile(self, dispatch, batch_id, branch_id, *, idempotency_key):
        """Opt-in provider observation; never start or deliver cancellation here."""
        batch, branch, _, _ = self._branch(dispatch, batch_id, branch_id)
        _, current_ref, _ = dispatch._bound_attempt(batch, branch, self.host)
        payload = {"attempt_ref": current_ref}
        receipt = self.attempts.attempt_reconcile(
            self._context(idempotency_key, {"attempt_intent_ref": branch["attempt_intent_ref"]}),
            payload,
        )
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        return self.observe(dispatch, batch_id, branch_id)
