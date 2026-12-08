"""Persist execution intent before provider calls; never replay unknown effects.

Strategy write directories remain disjoint from other task/strategy attempts,
including completed attempts. Pending or unknown attempts reserve their physical
directory even when a later execution_root revision uses another object ID.
"""

from __future__ import annotations

import uuid
from copy import deepcopy
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Mapping

from ...contracts import sha256_digest
from ...contracts.dto import CommandContext, ExecutionHandle, ObjectRef
from ...contracts.errors import (
    KernelError,
    capability_unavailable,
    invalid_input,
    permission_denied,
    reference_not_found,
    stale_revision,
)
from ...data.queries.service import QueryService
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ...domain.attempt.scope_snapshot import _scope_snapshot  # noqa: F401  (re-export)
from ...mode_policy import ModePolicy
from ..design.references import checked_payload, current, exact
from ..output_records import OutputRecordService, validate_candidate_outputs
from ..security import require_scope
from ..work_dispatch_basis import require_work_dispatch_basis
from .integration_inputs import (
    INPUT_MANIFEST,
    assert_integration_inputs_current,
    integration_input_id,
)

_RESULT_FIELDS = frozenset(
    {
        "status",
        "evidence_mode",
        "exit_code",
        "outputs",
        "changed_artifacts",
        "error_refs",
        "test_results",
        "usage",
        "usage_unknown_reason",
        "duration_ms",
        "source_refs",
        "completeness",
        "error",
        "output_artifacts",
        "cancel_status",
        "unrecognized_status",
        # Compensation evidence (B1): the provider's own stop outcome for an
        # unrecorded start, and the handle-persistence failure it answers.
        "provider_cancel_outcome",
        "handle_persistence_error",
        # Cancel delivery channel evidence (B3): whether a delivery channel
        # existed at all, and whether the provider was actually stopped.
        "cancel_delivery",
        "provider_stopped",
    }
)


def _result_fields(result):
    """Keep provider observations separate from kernel-owned execution identity."""
    return {key: value for key, value in result.items() if key in _RESULT_FIELDS}


class AttemptService:
    def __init__(
        self,
        store,
        executor=None,
        *,
        artifact_storage=None,
        trusted_result_principals=(),
        trusted_provider_principals: Mapping[str, Iterable[str]] | None = None,
        trusted_settlement_principals: Iterable[str] = (),
    ):
        self.store = store
        self.executor = executor
        self.artifact_storage = artifact_storage
        self.outputs = OutputRecordService(store)
        self.trusted_result_principals = frozenset(trusted_result_principals)
        self.trusted_settlement_principals = frozenset(trusted_settlement_principals)
        self.trusted_provider_principals = {
            key: frozenset(value) for key, value in (trusted_provider_principals or {}).items()
        }

    def _head(self, attempt_id):
        head = self.store.get_head("attempt", attempt_id, "current")
        if head is None:
            return None, None
        return self.store.get_revision(
            ObjectRef(self.store.project_id, "attempt", attempt_id, head["revision_id"])
        )["payload"], head

    def _attempt_status(self, attempt_id):
        body, _ = self._head(attempt_id)
        return body.get("status") if body else None

    def _publish(self, h, kind, oid, body):
        head = self.store.get_head(kind, oid, "current")
        # Task lifecycle progress must retain its actual parent so a frozen
        # parallel branch can verify phase-only descent without inventing it.
        parent = (
            ObjectRef(self.store.project_id, kind, oid, head["revision_id"])
            if kind == "task" and head is not None else None
        )
        ref = h.records.append_revision(kind, oid, body, kind + ".v1", parent)
        h.records.publish_head(ref, "current", str(head["head_version"]) if head else None)
        return ref

    def _derived(self, ctx, key, payload):
        return CommandContext(ctx.scope, ctx.command_id, key, sha256_digest(payload))

    def attempt_start(self, ctx, payload):
        return self._attempt_start(ctx, payload)

    def attempt_start_scoped(self, ctx, payload, *, binding):
        """Internal trusted binding port; never accepted from a command payload."""
        return self._attempt_start(ctx, payload, binding=binding)

    def _attempt_start(self, ctx, payload, *, binding=None):
        require_scope(self.store, ctx.scope, "attempt.execute")
        prepared = {}

        def cb(h):
            data = checked_payload("attempt.start", payload)
            packet_ref, rev = current(self.store, data["packet_ref"], "execution_packet")
            packet = rev["payload"]
            if packet.get("revoked") or packet["mode"] != ctx.scope.mode:
                raise KernelError(invalid_input("packet revoked or mode differs"))
            if data["strategy_id"] not in {s["strategy_id"] for s in packet["strategies"]}:
                raise KernelError(invalid_input("strategy is outside packet"))
            require_work_dispatch_basis(self.store, packet["task_ref"]["object_id"], packet)
            root_ref, root_rev = exact(self.store, data["execution_root_ref"], "execution_root")
            root = root_rev["payload"]
            _, base_rev = exact(self.store, packet["scope"]["execution_root_ref"], "execution_root")
            path = Path(root.get("path", "")).resolve()
            base = Path(base_rev["payload"].get("path", "")).resolve()
            if (
                root.get("task_ref") != packet["task_ref"]
                or root.get("strategy_id") != data["strategy_id"]
                or root.get("parent_ref") != packet["scope"]["execution_root_ref"]
                or path == base
                or not path.is_relative_to(base)
                or not path.is_dir()
            ):
                raise KernelError(
                    invalid_input("execution root is not isolated for this task and strategy")
                )
            if self.executor is None or self.artifact_storage is None:
                raise KernelError(
                    capability_unavailable("Executor and artifact storage must be configured")
                )
            caps = self.executor.capabilities()
            if binding is not None and not callable(getattr(self.executor, "start_scoped", None)):
                raise KernelError(
                    capability_unavailable("dispatch requires an explicitly scoped executor")
                )
            levels = {"none": 0, "directory_only": 1, "partial": 2, "os_enforced": 3}
            if (
                levels.get(caps.supported_sandbox_level, -1)
                < levels[packet["scope"]["required_sandbox_level"]]
            ):
                raise KernelError(
                    capability_unavailable("provider cannot enforce requested sandbox")
                )
            requires_attestation = ModePolicy.requires_provider_attestation(
                ctx.scope.mode, packet["scope"]["required_sandbox_level"]
            )
            if requires_attestation and not caps.attestation_valid():
                raise KernelError(
                    capability_unavailable(
                        "provider capability provenance is missing or expired"
                    )
                )
            if (
                ModePolicy.requires_os_enforced_provider(ctx.scope.mode)
                and caps.supported_sandbox_level != "os_enforced"
            ):
                raise KernelError(
                    capability_unavailable(
                        "production execution requires an attested os_enforced provider"
                    )
                )
            if (
                binding is None
                and not hasattr(self.executor, "start")
                and not ModePolicy.allows_unstarted_executor(ctx.scope.mode)
            ):
                raise KernelError(
                    capability_unavailable("production requires the ExecutorPort interface")
                )
            for other in QueryService(self.store).latest_revisions("attempt"):
                p = other["payload"]
                previous_root = p.get("execution_root_ref")
                if previous_root is None:
                    continue
                previous = exact(self.store, previous_root, "execution_root")[1]["payload"]
                previous_path = Path(previous["path"]).resolve()
                overlapping = (
                    path == previous_path
                    or path.is_relative_to(previous_path)
                    or previous_path.is_relative_to(path)
                )
                previous_task = p.get("task_ref", {})
                same_task = all(
                    previous_task.get(key) == packet["task_ref"][key]
                    for key in ("project_id", "object_type", "object_id")
                )
                same_strategy = same_task and p.get("strategy_id") == data["strategy_id"]
                if overlapping and not same_strategy:
                    raise KernelError(
                        invalid_input("execution directory overlaps another task or strategy")
                    )
                if overlapping and not flow.attempt_is_terminal(p.get("status")):
                    raise KernelError(
                        invalid_input("execution directory is already active or unknown")
                    )
            task_id = packet["task_ref"]["object_id"]
            task_head = self.store.get_head("task", task_id, "current")
            task = self.store.get_revision(
                ObjectRef(self.store.project_id, "task", task_id, task_head["revision_id"])
            )["payload"]
            # A re-plan keeps the earlier packet's own head for historical reads.
            # Older task records without a packet pointer retain their entry path.
            if "packet_ref" in task and task["packet_ref"] != packet_ref.to_dict():
                raise KernelError(stale_revision("execution packet is no longer current for the task"))
            transition = flow.task_transition(task["phase"], "attempt.start")
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)
            aid = "attempt-" + uuid.uuid4().hex[:16]
            body = {
                "attempt_id": aid,
                "task_ref": packet["task_ref"],
                "packet_ref": packet_ref.to_dict(),
                "strategy_id": data["strategy_id"],
                "execution_root_ref": root_ref.to_dict(),
                "status": "starting",
                "mode": ctx.scope.mode,
                "epoch": "1",
                "provider_id": caps.provider_id,
                "provider_capabilities": caps.to_dict(),
                "provider_capability_attestation": caps.attestation_dict(),
                "execution_scope": _scope_snapshot(ctx.scope),
                "usage": None,
                "usage_unknown_reason": "provider has not reported usage",
            }
            boundary = None
            if binding is not None:
                identity, boundary = binding.prepare(
                    ctx, packet_ref, packet, root_ref, root, caps
                )
                body.update(identity)
            integration_slot = integration_input_id(packet_ref.to_dict(), root_ref.to_dict())
            if self.store.get_head(INPUT_MANIFEST, integration_slot, "current"):
                if not body.get("integration_inputs_ref"):
                    raise KernelError(invalid_input("this integration root requires a trusted bound handoff"))
                assert_integration_inputs_current(self.store, body)
            body.update(self.outputs.prepare(packet, data["strategy_id"], aid, path))
            r = self._publish(h, "attempt", aid, body)
            if binding is not None:
                binding.record_intent(h, r, body)
            self._publish(h, "task", task_id, {**task, "phase": transition.to_state})
            h.outcome.object_refs = (r,)
            h.outcome.operation_id = aid
            prepared.update(
                body=body, path=str(path), packet_ref=packet_ref, root_ref=root_ref,
                boundary=boundary,
            )

        uow = UnitOfWork(self.store, ctx, "attempt.start")
        receipt = uow.execute(cb)
        if receipt.status != "accepted" or not uow.did_commit:
            return receipt
        aid = receipt.operation_id
        body = prepared["body"]
        try:
            output_path = self.outputs.create_directory(body, prepared["path"])
        except Exception as exc:
            self._apply_attempt_status(
                ctx,
                aid,
                "unknown",
                aid + ":output-directory-failed",
                {"status": "unknown", "error": {"type": type(exc).__name__}},
            )
            return receipt
        if output_path is not None:
            body = {**body, "output_root_path": output_path}
        if binding is not None or hasattr(self.executor, "start"):
            try:
                args = (prepared["packet_ref"], dict(body), prepared["root_ref"], ctx.scope, "1")
                if binding is not None:
                    handle = self.executor.start_scoped(*args, boundary=prepared["boundary"])
                else:
                    handle = self.executor.start(*args)
                if (
                    handle.attempt_id != aid
                    or handle.operation_id != aid
                    or handle.epoch != "1"
                    or handle.provider_id != body["provider_id"]
                ):
                    raise ValueError("provider handle ownership mismatch")
            except Exception as exc:
                self._settle(
                    ctx,
                    aid,
                    "unknown",
                    {
                        "status": "unknown",
                        "error": {"type": type(exc).__name__, "message": str(exc)},
                    },
                )
                return receipt
            try:
                self._persist_handle(ctx, aid, handle)
            except Exception:
                # B1: the provider is live but its handle could not be made
                # durable — a lost handle can never be observed or cancelled
                # again, so stop the run now while the in-memory handle still
                # works, then surface the original persistence failure.
                self._compensate_unrecorded_start(ctx, aid, handle)
                raise
            try:
                outcome = self.executor.poll(ctx.scope, handle)
                if outcome.handle != handle or outcome.evidence_mode != ctx.scope.mode:
                    raise ValueError("provider result handle or evidence mode differs")
                result = outcome.to_dict()
            except Exception as exc:
                result = {
                    "status": "unknown",
                    "error": {"type": type(exc).__name__, "message": str(exc)},
                }
        else:
            handle = ExecutionHandle(
                "handle-" + aid,
                body["provider_id"],
                aid,
                aid,
                aid,
                "1",
                datetime.now(timezone.utc).isoformat(),
            )
            self._persist_handle(ctx, aid, handle)
            try:
                result = self.executor.run(body["strategy_id"], prepared["path"])
            except Exception as exc:
                result = {
                    "status": "unknown",
                    "error": {"type": type(exc).__name__, "message": str(exc)},
                }
        self._settle(ctx, aid, result.get("status", "unknown"), result)
        return receipt

    def _record_handle(self, ctx, aid, handle):
        def cb(h):
            prior, _ = self._head(aid)
            if prior is None:
                raise KernelError(invalid_input("attempt missing"))
            if flow.attempt_is_terminal(prior["status"]):
                # A concurrent cancel may have interrupted the unobservable
                # start; a late handle must never regress a terminal attempt.
                raise KernelError(
                    stale_revision("attempt is already terminal; execution handle not recorded")
                )
            h.outcome.object_refs = (
                self._publish(
                    h,
                    "attempt",
                    aid,
                    {
                        **prior,
                        "status": "running",
                        "execution_handle_id": handle.execution_handle_id,
                        "execution_handle": asdict(handle),
                    },
                ),
            )

        result = UnitOfWork(
            self.store, self._derived(ctx, aid + ":handle", asdict(handle)), "attempt.handle"
        ).execute(cb)
        if result.status == "rejected":
            raise KernelError(result.error)

    def _persist_handle(self, ctx, aid, handle):
        try:
            self._record_handle(ctx, aid, handle)
        except Exception as exc:
            # Keep the original failure durable while the attempt stays
            # `starting`: the provider may be live, so no terminal claim here.
            self._note_handle_failure(ctx, aid, handle, exc)
            raise

    def _note_handle_failure(self, ctx, aid, handle, exc):
        """Record a lost handle without pretending the attempt is running.

        The attempt remains `starting` and non-terminal; the evidence lets a
        later `attempt.cancel` converge it to `interrupted` instead of guessing.
        The provider is never started again from here.
        """
        detail = {"type": type(exc).__name__, "message": str(exc)}
        if isinstance(exc, KernelError):
            detail["code"] = exc.error.code

        def cb(h):
            prior, _ = self._head(aid)
            if prior is None or flow.attempt_is_terminal(prior.get("status", "unknown")):
                return
            ref = self._publish(
                h,
                "attempt",
                aid,
                {
                    **prior,
                    "handle_persistence_error": detail,
                    "unrecorded_execution_handle_id": handle.execution_handle_id,
                    "unrecorded_provider_run_id": handle.provider_run_id,
                },
            )
            h.audit(
                "attempt.handle_unrecorded",
                {
                    "attempt_id": aid,
                    "execution_handle_id": handle.execution_handle_id,
                    "provider_run_id": handle.provider_run_id,
                    "error": detail,
                },
                object_refs=[ref.to_dict()],
            )
            h.outcome.object_refs = (ref,)

        try:
            UnitOfWork(
                self.store,
                self._derived(ctx, aid + ":handle-failure", asdict(handle)),
                "attempt.handle",
            ).execute(cb)
        except Exception as note_exc:
            # A store failure here must not hide the original provider/handle
            # failure from the caller — but it must not vanish silently either:
            # without the note a dead start is indistinguishable from one that
            # is still in progress. Chain it onto the original failure (B1).
            raise RuntimeError(
                f"execution handle failure could not be recorded: {note_exc}"
            ) from exc

    def _compensate_unrecorded_start(self, ctx, aid, handle):
        """Stop a live provider run whose handle failed to persist (B1).

        Without a durable handle the kernel can neither observe nor cancel the
        run again, so the in-memory handle is used immediately to stop it. A
        confirmed stop settles `interrupted` — the attempt never observably
        ran, and `starting -> cancelled` is not a legal transition — while the
        provider's own cancel outcome is preserved as evidence. Anything that
        prevents the stop, or its recording, is raised and never swallowed: a
        silently lost stop is exactly the runaway this compensation closes.
        """
        detail = {
            "type": "UnrecordedExecutionHandle",
            "message": "execution handle could not be persisted; provider stop attempted",
        }
        stopped = None
        stop_error = None
        if self.executor is not None and self.executor.capabilities().can_cancel:
            try:
                outcome = self.executor.cancel(
                    ctx.scope,
                    handle,
                    "execution handle unrecorded; stopping the unmanaged provider run",
                )
                if outcome.handle != handle or outcome.evidence_mode != ctx.scope.mode:
                    raise ValueError("cancel result handle or evidence mode differs")
                stopped = outcome
            except Exception as exc:
                stop_error = exc
        else:
            stop_error = RuntimeError("executor cannot cancel provider runs")
        if stopped is not None:
            prior, _ = self._head(aid)
            persistence_error = prior.get("handle_persistence_error") or detail
            self._settle(
                ctx,
                aid,
                "interrupted",
                {
                    "status": "interrupted",
                    "cancel_status": "confirmed",
                    "handle_persistence_error": persistence_error,
                    "provider_cancel_outcome": stopped.to_dict(),
                },
                expected_status="starting",
                allow_capture_failure=True,
                audit={
                    "event": "attempt.start.unrecorded_handle_stopped",
                    "payload": {"attempt_id": aid},
                },
            )
            return
        self._mark_unstopped_start(ctx, aid, handle, detail, stop_error)

    def _mark_unstopped_start(self, ctx, aid, handle, detail, stop_error):
        """Record a stop that could not be delivered for an unrecorded start."""

        def cb(h):
            prior, _ = self._head(aid)
            if prior is None or flow.attempt_is_terminal(prior.get("status", "unknown")):
                return
            ref = self._publish(
                h,
                "attempt",
                aid,
                {
                    **prior,
                    "cancel_status": "unknown",
                    # The original handle-persistence failure (recorded by the
                    # note) outranks this marker's generic detail.
                    "handle_persistence_error": prior.get("handle_persistence_error") or detail,
                    "unrecorded_execution_handle_id": handle.execution_handle_id,
                    "unrecorded_provider_run_id": handle.provider_run_id,
                    "unrecorded_stop_error": {
                        "type": type(stop_error).__name__,
                        "message": str(stop_error),
                    },
                },
            )
            h.outcome.object_refs = (ref,)

        try:
            UnitOfWork(
                self.store,
                self._derived(ctx, aid + ":unrecorded-stop", asdict(handle)),
                "attempt.handle",
            ).execute(cb)
        except Exception as exc:
            raise RuntimeError(
                "unrecorded provider run could neither be stopped nor have "
                "its outstanding stop recorded"
            ) from exc

    def _reconcile_identity(self, ctx, attempt_id, body):
        history = self.store.revision_payloads("attempt", attempt_id)
        original = history[0]["payload"] if history else {}
        scope = original.get("execution_scope")
        if scope is None:
            raise KernelError(
                capability_unavailable("attempt has no original execution scope snapshot")
            )
        immutable = {
            "attempt_id", "task_ref", "packet_ref", "strategy_id", "execution_root_ref",
            "mode", "epoch", "provider_id", "provider_capabilities", "execution_scope",
        } | {key for key in original if key.startswith("dispatch_")}
        if (
            original.get("attempt_id") != attempt_id
            or any(body.get(key) != original.get(key) for key in immutable)
            or scope != _scope_snapshot(ctx.scope)
            or body.get("mode") != ctx.scope.mode
        ):
            raise KernelError(invalid_input("attempt execution identity or original scope differs"))
        _, root_row = exact(self.store, body.get("execution_root_ref"), "execution_root")
        _, packet_row = exact(self.store, body.get("packet_ref"), "execution_packet")
        root, packet = root_row["payload"], packet_row["payload"]
        if (
            root.get("task_ref") != body.get("task_ref")
            or root.get("strategy_id") != body.get("strategy_id")
            or root.get("parent_ref") != packet.get("scope", {}).get("execution_root_ref")
            or packet.get("task_ref") != body.get("task_ref")
            or packet.get("mode") != body.get("mode")
        ):
            raise KernelError(invalid_input("attempt execution root binding differs"))
        raw = body.get("execution_handle")
        recorded = next(
            (row["payload"].get("execution_handle") for row in history
             if row["payload"].get("execution_handle")), None,
        )
        if raw != recorded:
            raise KernelError(invalid_input("attempt durable execution handle changed"))
        if raw is None:
            if body.get("execution_handle_id") is not None:
                raise KernelError(invalid_input("attempt execution handle is incomplete"))
            return None
        try:
            values = dict(raw)
            if values.get("capabilities_ref") is not None:
                values["capabilities_ref"] = ObjectRef.from_dict(values["capabilities_ref"])
            handle = ExecutionHandle(**values)
        except (TypeError, ValueError, KeyError) as exc:
            raise KernelError(invalid_input("invalid durable execution handle")) from exc
        if (
            handle.execution_handle_id != body.get("execution_handle_id")
            or handle.attempt_id != attempt_id
            or handle.operation_id != attempt_id
            or handle.provider_id != body.get("provider_id")
            or handle.epoch != body.get("epoch")
        ):
            raise KernelError(invalid_input("attempt durable execution handle identity differs"))
        return handle

    def attempt_reconcile(self, ctx, payload):
        """Observe a durable handle once after a committed intent; never restart it."""
        require_scope(self.store, ctx.scope, "attempt.execute")
        target = payload
        if isinstance(payload, Mapping) and set(payload) == {"attempt_ref"}:
            try:
                raw = payload["attempt_ref"]
                ref = raw if isinstance(raw, ObjectRef) else ObjectRef.from_dict(raw)
                # A replay may carry the attempt's newer settled revision. The
                # key still names the same observation, never another provider
                # call; fresh commands validate the exact current ref below.
                target = {"attempt_identity": {
                    "project_id": ref.project_id, "object_type": ref.object_type,
                    "object_id": ref.object_id,
                }}
            except (TypeError, KeyError, ValueError):
                pass
        bound = self._derived(ctx, ctx.idempotency_key, {
            "command": "attempt.reconcile", "payload": target,
            "execution_scope": _scope_snapshot(ctx.scope),
        })
        prepared = {}

        def cb(h):
            if not isinstance(payload, Mapping) or set(payload) != {"attempt_ref"}:
                raise KernelError(invalid_input("reconcile requires only an exact attempt_ref"))
            ref, row = current(self.store, payload["attempt_ref"], "attempt")
            raw_ref = payload["attempt_ref"]
            if isinstance(raw_ref, Mapping) and raw_ref.get("digest", row["digest"]) != row["digest"]:
                raise KernelError(invalid_input("attempt reference digest differs"))
            body = row["payload"]
            handle = self._reconcile_identity(ctx, ref.object_id, body)
            h.outcome.object_refs = (ref,)
            if flow.attempt_is_terminal(body["status"]):
                if body.get("output_manifest_ref"):
                    h.outcome.result_refs = (ObjectRef.from_dict(body["output_manifest_ref"]),)
                return
            if handle is not None:
                if self.executor is None or not callable(getattr(self.executor, "reconcile", None)):
                    raise KernelError(capability_unavailable("executor observation is not configured"))
                if self.executor.capabilities().provider_id != body["provider_id"]:
                    raise KernelError(invalid_input("configured executor provider differs"))
            obs_id = "observation-" + uuid.uuid4().hex[:16]
            intent = h.records.append_revision(
                "attempt_observation", obs_id,
                {
                    "attempt_ref": ref.to_dict(), "execution_handle": body.get("execution_handle"),
                    "execution_root_ref": body["execution_root_ref"],
                    "execution_scope_digest": sha256_digest(body["execution_scope"]),
                    "provider_id": body["provider_id"], "epoch": body["epoch"],
                    "status": "pending" if handle else "unavailable_without_handle",
                },
                "attempt_observation.v0.1.0",
            )
            h.audit("attempt.reconcile.requested", {"attempt_id": ref.object_id},
                    object_refs=[ref.to_dict(), intent.to_dict()])
            h.outcome.object_refs = (ref, intent)
            h.outcome.operation_id = ref.object_id
            prepared.update(
                attempt_id=ref.object_id, handle=handle, observation_id=obs_id,
            )

        uow = UnitOfWork(self.store, bound, "attempt.reconcile")
        receipt = uow.execute(cb)
        if receipt.status != "accepted" or not uow.did_commit or not prepared:
            return receipt
        attempt_id, handle = prepared["attempt_id"], prepared["handle"]
        observation_id = prepared["observation_id"]
        prior, _ = self._head(attempt_id)
        self._reconcile_identity(ctx, attempt_id, prior)
        if flow.attempt_is_terminal(prior["status"]):
            # A concurrent settle won the race; the observation still created
            # above must not stay pending (B5) — resolve it against the
            # attempt's now-terminal state.
            self._resolve_observation(ctx, attempt_id, observation_id)
            return receipt
        if (
            prior.get("cancel_status") == "pending"
            and handle is not None
            # A stop the kernel still owes the provider is redelivered (B2).
            # A stop that WAS delivered and answered `unknown` must not be
            # repeated on every observation: the poll below is the only way a
            # later observation can confirm it (20261028-frontend-design-vs-wiring G8).
            and prior.get("cancel_delivery") != "delivered"
        ):
            # Observation redelivers a committed-but-maybe-undelivered cancel
            # (B2) instead of polling past a stop the kernel still owes the
            # provider.
            self._deliver_cancel(ctx, attempt_id, prior)
            self._resolve_observation(ctx, attempt_id, observation_id)
            return receipt
        try:
            if handle is None:
                raise RuntimeError("provider observation unavailable without a durable handle")
            outcome = self.executor.reconcile(ctx.scope, handle)
            if outcome.handle != handle or outcome.evidence_mode != ctx.scope.mode:
                raise ValueError("provider observation handle or evidence mode differs")
            result = outcome.to_dict()
        except Exception as exc:
            result = {
                "status": "unknown", "evidence_mode": ctx.scope.mode,
                "error": {"type": type(exc).__name__, "message": str(exc)},
            }
        self._settle(
            ctx, attempt_id, result.get("status", "unknown"), result,
            settlement_key=attempt_id + ":observation:" + sha256_digest({
                "key": ctx.idempotency_key, "input_hash": bound.input_hash,
            })[:16],
            identity_guard=lambda body: self._reconcile_identity(ctx, attempt_id, body),
            audit={"event": "attempt.reconcile.observed", "payload": {"attempt_id": attempt_id}},
        )
        self._resolve_observation(ctx, attempt_id, observation_id)
        return receipt

    def _resolve_observation(self, ctx, attempt_id, observation_id):
        """Write back an observation's outcome once its observe flow ends (B5).

        Observations are created `pending` and must never stay that way
        forever: this appends a resolution revision — history is never
        rewritten — and advances the observation head with the attempt's
        settled status and a reference to its result evidence.
        """

        def cb(h):
            revisions = self.store.revision_payloads("attempt_observation", observation_id)
            if not revisions:
                return
            body = revisions[-1]["payload"]
            if body.get("status") != "pending":
                return
            attempt, _ = self._head(attempt_id)
            attempt_status = attempt.get("status", "unknown") if attempt else "unknown"
            record = {
                **body,
                "status": "resolved",
                "attempt_status": attempt_status,
                "result_ref": (attempt or {}).get("source_result_ref"),
            }
            ref = self._publish(h, "attempt_observation", observation_id, record)
            h.outcome.object_refs = (ref,)
            h.audit(
                "attempt.reconcile.observation_resolved",
                {
                    "attempt_id": attempt_id,
                    "observation_id": observation_id,
                    "attempt_status": attempt_status,
                },
                object_refs=[ref.to_dict()],
            )

        result = UnitOfWork(
            self.store,
            self._derived(
                ctx, observation_id + ":resolved", {"observation_id": observation_id}
            ),
            "attempt.reconcile",
        ).execute(cb)
        if result.status == "rejected":
            raise KernelError(result.error)

    def attempt_register_candidate(self, ctx, payload):
        """Public v1.1 entry that freezes one candidate manifest for an attempt.

        Before this command the candidate manifest could only be written by the
        host directly into the Store, which left a completed attempt with no
        verification candidate on the public command face. The manifest is
        immutable once frozen; re-registering the same digest is idempotent.
        """
        require_scope(self.store, ctx.scope, "attempt.execute")
        if not isinstance(payload, Mapping):
            raise KernelError(invalid_input("candidate payload must be a mapping"))
        artifacts = payload.get("artifacts")
        if not isinstance(artifacts, list) or not artifacts:
            raise KernelError(invalid_input("candidate requires a nonempty artifacts list"))
        entry_ids = tuple(payload.get("output_entry_ids") or ())

        def cb(h):
            ref, attempt = current(self.store, payload["attempt_ref"], "attempt")
            body = attempt["payload"]
            if not flow.attempt_is_terminal(body["status"]):
                raise KernelError(
                    invalid_input("candidate can be registered only for a settled attempt")
                )
            candidate = {
                "attempt_ref": ref.to_dict(),
                "candidate_digest": payload["candidate_digest"],
                "artifacts": deepcopy(artifacts),
                "output_entry_ids": list(entry_ids),
            }
            if payload.get("note"):
                candidate["note"] = payload["note"]
            # A governed attempt may only bind captured, ready output bytes.
            validate_candidate_outputs(self.store, body, candidate)
            oid = (
                "cand-"
                + sha256_digest(
                    {"attempt_id": ref.object_id, "digest": payload["candidate_digest"]}
                )[:16]
            )
            existing = self.store.get_head("candidate_manifest", oid, "current")
            if existing is not None:
                row = self.store.get_revision(
                    ObjectRef(self.store.project_id, "candidate_manifest", oid, existing["revision_id"])
                )
                if row["payload"].get("candidate_digest") != payload["candidate_digest"]:
                    raise KernelError(invalid_input("candidate id collides with another digest"))
                h.outcome.object_refs = (
                    ObjectRef(
                        self.store.project_id,
                        "candidate_manifest",
                        oid,
                        existing["revision_id"],
                    ),
                )
                h.audit(
                    "attempt.candidate.replayed",
                    payload={"attempt_id": ref.object_id, "candidate_id": oid},
                    object_refs=[h.outcome.object_refs[0].to_dict()],
                )
                return
            r = h.records.append_revision(
                "candidate_manifest", oid, candidate, "candidate_manifest.v1"
            )
            h.records.publish_head(r, "current")
            h.outcome.object_refs = (r,)
            h.audit(
                "attempt.candidate.registered",
                payload={"attempt_id": ref.object_id, "candidate_id": oid},
                object_refs=[r.to_dict()],
            )

        return UnitOfWork(self.store, ctx, "attempt.register_candidate").execute(cb)

    def _settle(
        self,
        ctx,
        attempt_id,
        status,
        result,
        *,
        source_result_ref=None,
        expected_status=None,
        require_no_handle=False,
        allow_capture_failure=False,
        audit=None,
        identity_guard=None,
        settlement_key=None,
    ):
        result = dict(result)
        if status not in {"running", "completed", "failed", "cancelled", "interrupted", "unknown"}:
            result["unrecognized_status"] = status
            status = "unknown"
        artifacts = {}
        for name in ("stdout", "stderr"):
            value = result.pop(name, None)
            if value is not None:
                raw = value.encode("utf-8") if isinstance(value, str) else bytes(value)
                staged = self.artifact_storage.stage(raw, "text/plain")
                artifacts[name] = self.artifact_storage.publish(staged, "text/plain").to_dict()
        result.pop("execution_handle_id", None)
        if artifacts:
            result["output_artifacts"] = artifacts
        result["status"] = status
        manifest_ref = None
        prior, _ = self._head(attempt_id)
        if identity_guard is not None:
            identity_guard(prior)
        if (
            flow.attempt_is_terminal(status)
            and prior
            and not flow.attempt_is_terminal(prior["status"])
        ):
            try:
                manifest_ref = self.outputs.capture(ctx, attempt_id)
            except KernelError as exc:
                result = {**result, "output_capture_error": exc.error.to_dict()}
                if not allow_capture_failure:
                    result["status"] = "unknown"
                    status = "unknown"
        receipt = self._apply_attempt_status(
            ctx,
            attempt_id,
            status,
            settlement_key or attempt_id + ":result:" + sha256_digest(result)[:16],
            result,
            output_manifest_ref=manifest_ref,
            source_result_ref=source_result_ref,
            expected_status=expected_status,
            require_no_handle=require_no_handle,
            audit=audit,
            identity_guard=identity_guard,
        )
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        return receipt

    def _apply_attempt_status(
        self,
        ctx,
        attempt_id,
        status,
        idem_key,
        result,
        *,
        output_manifest_ref=None,
        source_result_ref=None,
        expected_status=None,
        require_no_handle=False,
        audit=None,
        identity_guard=None,
    ):
        require_scope(self.store, ctx.scope, "attempt.execute")

        def cb(h):
            prior, _ = self._head(attempt_id)
            if prior is None:
                raise KernelError(invalid_input("attempt missing"))
            if identity_guard is not None:
                identity_guard(prior)
            if flow.attempt_is_terminal(prior["status"]):
                h.audit("attempt.late_result", {"attempt_id": attempt_id, "result": result})
                return
            if expected_status is not None and prior["status"] != expected_status:
                raise KernelError(
                    stale_revision(
                        f"attempt status changed from {expected_status} to {prior['status']}"
                    )
                )
            if require_no_handle and prior.get("execution_handle"):
                raise KernelError(
                    stale_revision("an execution handle was recorded during cancellation")
                )
            if status != prior["status"] and not flow.attempt_transition(prior["status"], status):
                raise KernelError(invalid_input("illegal attempt outcome transition"))
            source = {
                "attempt_id": attempt_id,
                "epoch": prior["epoch"],
                "provider_id": prior["provider_id"],
                "execution_handle_id": prior.get("execution_handle_id"),
                "result": result,
            }
            sr = source_result_ref or h.records.append_revision(
                "source_result", "result-" + uuid.uuid4().hex[:16], source, "source_result.v1"
            )
            body = {
                **prior,
                **_result_fields(result),
                "status": status,
                "source_result_ref": sr.to_dict(),
            }
            if output_manifest_ref is not None:
                body["output_manifest_ref"] = output_manifest_ref.to_dict()
            if "output_capture_error" in result:
                body["output_capture_error"] = result["output_capture_error"]
            if status == "cancelled":
                body["cancel_status"] = "confirmed"
            ref = self._publish(h, "attempt", attempt_id, body)
            h.outcome.object_refs = (ref,)
            if audit is not None:
                h.audit(
                    audit["event"],
                    {**audit.get("payload", {}), "attempt_status": status},
                    object_refs=[ref.to_dict()],
                )

        return UnitOfWork(
            self.store, self._derived(ctx, idem_key, result), "attempt.settle"
        ).execute(cb)

    def attempt_cancel(self, ctx, payload):
        require_scope(self.store, ctx.scope, "attempt.execute")
        saved = {}

        def cb(h):
            data = checked_payload("attempt.cancel", payload)
            ref, _ = exact(self.store, data["attempt_ref"], "attempt")
            prior, head = self._head(ref.object_id)
            if flow.attempt_is_terminal(prior["status"]):
                raise KernelError(invalid_input("attempt is already terminal"))
            unobservable_start = prior["status"] == "starting" and not prior.get("execution_handle")
            body = {**prior, "cancel_status": "pending", "cancel_reason": data["reason"]}
            if not unobservable_start and not self._cancel_deliverable(body):
                # B3: no delivery channel exists for this attempt, so the
                # committed intent must not stay silently pending — the record
                # and this receipt declare it, and state plainly that the
                # provider was NOT stopped. No terminal claim is made here.
                body.update(self._not_configured_marker(body))
            r = self._publish(h, "attempt", ref.object_id, body)
            h.outcome.object_refs = (r,)
            if body.get("cancel_delivery") == "not_configured":
                h.audit(
                    "attempt.cancel.not_configured",
                    {
                        "attempt_id": ref.object_id,
                        "cancel_delivery": "not_configured",
                        "provider_stopped": False,
                        "detail": body.get("cancel_delivery_detail"),
                    },
                    object_refs=[r.to_dict()],
                )
            saved.update(body=body, aid=ref.object_id, unobservable_start=unobservable_start)

        uow = UnitOfWork(self.store, ctx, "attempt.cancel")
        receipt = uow.execute(cb)
        if receipt.status == "rejected":
            return receipt
        if uow.did_commit:
            body, aid = saved["body"], saved["aid"]
        else:
            # Replay of an already-committed cancel. The delivery side effect
            # may have been lost to a crash between the committed intent and
            # the provider delivery, so re-resolve the attempt and redeliver
            # any still-outstanding intent (B2; idempotent by durable handle).
            data = checked_payload("attempt.cancel", payload)
            ref, _ = exact(self.store, data["attempt_ref"], "attempt")
            body, _head = self._head(ref.object_id)
            if body is None:
                return receipt
            aid = ref.object_id
        if body["status"] == "starting" and not body.get("execution_handle"):
            self._converge_unobservable_starting(ctx, aid, body)
            return receipt
        if (
            not flow.attempt_is_terminal(body["status"])
            and body.get("cancel_status") == "pending"
        ):
            self._deliver_cancel(ctx, aid, body)
        return receipt

    def _deliver_cancel(self, ctx, aid, body):
        """Deliver an outstanding cancel intent and settle by its outcome.

        Shared by the fresh command path, by replays whose delivery side
        effect was lost, and by `attempt.reconcile` redelivery. The durable
        handle keys the provider call, so repeats are safe. A failed delivery
        settles `unknown` with `cancel_status: pending` — never a fake
        success — leaving the intent outstanding for the next retry or
        reconcile instead of claiming the provider was stopped. A missing
        delivery channel is declared explicitly on the attempt record (B3)
        instead of returning silently.
        """
        if self.executor is None or not self.executor.capabilities().can_cancel:
            self._record_cancel_not_configured(ctx, aid, body)
            return
        if not body.get("execution_handle"):
            self._record_cancel_not_configured(ctx, aid, body)
            return
        try:
            handle = ExecutionHandle(**body["execution_handle"])
            outcome = self.executor.cancel(ctx.scope, handle, body["cancel_reason"])
            if outcome.handle != handle or outcome.evidence_mode != ctx.scope.mode:
                raise ValueError("cancel result handle or evidence mode differs")
            self._settle(
                ctx,
                aid,
                outcome.status,
                {
                    **outcome.to_dict(),
                    # B3: keep the delivery marker truthful — a later
                    # successful delivery supersedes an earlier
                    # not_configured declaration on the same attempt.
                    "cancel_delivery": "delivered",
                    "provider_stopped": True,
                },
            )
        except Exception as exc:
            self._settle(
                ctx,
                aid,
                "unknown",
                {
                    "status": "unknown",
                    "cancel_status": "pending",
                    "error": {"type": type(exc).__name__, "message": str(exc)},
                },
            )

    def _cancel_deliverable(self, body):
        """Whether a cancel delivery channel exists for this attempt right now."""
        return (
            self.executor is not None
            and self.executor.capabilities().can_cancel
            and bool(body.get("execution_handle"))
        )

    def _not_configured_marker(self, body):
        """B3 evidence that no cancel delivery channel exists for this attempt."""
        if self.executor is None:
            detail = {"reason": "executor_not_configured"}
        elif not self.executor.capabilities().can_cancel:
            detail = {"reason": "executor_cannot_cancel"}
        else:
            detail = {"reason": "no_durable_execution_handle"}
        return {
            "cancel_delivery": "not_configured",
            "provider_stopped": False,
            "cancel_delivery_detail": detail,
        }

    def _record_cancel_not_configured(self, ctx, aid, body):
        """Declare a missing cancel delivery channel on a committed intent (B3).

        Reached from replays and redeliveries whose original commit predates
        the explicit marker. The intent stays `cancel_status: pending` — never
        a fake success — while the record states plainly that the provider was
        not stopped. Idempotent: an existing declaration is never stacked.
        """
        marker = self._not_configured_marker(body)

        def cb(h):
            prior, _ = self._head(aid)
            if prior is None or flow.attempt_is_terminal(prior.get("status", "unknown")):
                return
            if prior.get("cancel_delivery") == "not_configured":
                return
            record = {**prior, **marker, "cancel_status": "pending"}
            ref = self._publish(h, "attempt", aid, record)
            h.outcome.object_refs = (ref,)
            h.audit(
                "attempt.cancel.not_configured",
                {
                    "attempt_id": aid,
                    "cancel_delivery": "not_configured",
                    "provider_stopped": False,
                    "detail": marker["cancel_delivery_detail"],
                },
                object_refs=[ref.to_dict()],
            )

        result = UnitOfWork(
            self.store,
            self._derived(
                ctx,
                aid + ":cancel-not-configured",
                {"attempt_id": aid, "cancel_delivery": "not_configured"},
            ),
            "attempt.cancel",
        ).execute(cb)
        if result.status == "rejected":
            raise KernelError(result.error)

    def _converge_unobservable_starting(self, ctx, attempt_id, body):
        """Terminal `interrupted` for a starting attempt with no durable handle.

        The provider may have started, but without a handle the kernel can
        neither observe nor cancel it. `cancelled` would assert a confirmed
        stop; `interrupted` records the unknown outcome instead, and the
        provider is never called again.
        """
        reason = body.get("cancel_reason", "")
        result = {
            "status": "interrupted",
            "cancel_status": "unknown",
            "cancel_reason": reason,
            "provider_observation": "unavailable_without_handle",
            "provider_restarted": False,
            "error": {
                "type": "UnobservableStartingAttempt",
                "message": (
                    "no durable execution handle; provider start outcome is unknown "
                    "and cancellation is unconfirmed"
                ),
            },
        }
        if body.get("handle_persistence_error") is not None:
            result["handle_persistence_error"] = body["handle_persistence_error"]
        self._settle(
            ctx,
            attempt_id,
            "interrupted",
            result,
            expected_status="starting",
            require_no_handle=True,
            # A released output directory must not strand the attempt in
            # `unknown`; keep the terminal interruption and record the capture
            # failure for closure/evidence instead.
            allow_capture_failure=True,
            audit={
                "event": "attempt.cancel.unobservable",
                "payload": {
                    "attempt_id": attempt_id,
                    "reason": reason,
                    "provider_observation": "unavailable_without_handle",
                    "provider_restarted": False,
                    "cancel_status": "unknown",
                    "handle_persistence_error": body.get("handle_persistence_error"),
                },
            },
        )

    def attempt_settle(self, ctx, payload):
        require_scope(self.store, ctx.scope, "attempt.execute")
        prepared = {}

        def cb(h):
            data = checked_payload("attempt.settle", payload)
            _, row = exact(self.store, data["source_result_ref"], "source_result")
            if row["principal_id"] not in self.trusted_result_principals:
                raise KernelError(
                    invalid_input("result is not from an explicitly trusted ingestion principal")
                )
            source = row["payload"]
            body, head = self._head(source["attempt_id"])
            if body is None:
                raise KernelError(invalid_input("source result attempt is missing"))
            if body.get("mode") != ctx.scope.mode:
                raise KernelError(
                    invalid_input("settlement scope differs from the persisted attempt mode")
                )
            if (
                data["execution_handle_id"] != body.get("execution_handle_id")
                or source.get("execution_handle_id") != body.get("execution_handle_id")
                or source.get("epoch") != body["epoch"]
                or source.get("provider_id") != body["provider_id"]
            ):
                raise KernelError(
                    stale_revision("late or foreign result cannot settle this attempt")
                )
            if body["provider_id"] not in self.trusted_provider_principals.get(
                row["principal_id"], ()
            ):
                raise KernelError(
                    invalid_input("result principal is not trusted for this provider")
                )
            result = source["result"]
            if not isinstance(result, dict) or result.get("status") not in {
                "completed",
                "failed",
                "cancelled",
                "interrupted",
                "unknown",
                "running",
            }:
                raise KernelError(invalid_input("source result has no valid outcome"))
            if result.get("evidence_mode") != body["mode"]:
                raise KernelError(invalid_input("source result evidence mode differs"))
            from ..design.references import validate_refs

            validate_refs(self.store, result)
            if not flow.attempt_transition(body["status"], result["status"]):
                raise KernelError(invalid_input("result cannot change terminal state"))
            if "output_policy" in body and flow.attempt_is_terminal(result["status"]):
                prepared.update(
                    attempt_id=source["attempt_id"],
                    result=result,
                    source_ref=ObjectRef.from_dict(data["source_result_ref"]),
                )
                h.outcome.operation_id = source["attempt_id"]
                h.audit("attempt.output_collection_requested", {"attempt_id": source["attempt_id"]})
                return
            h.outcome.object_refs = (
                self._publish(
                    h,
                    "attempt",
                    source["attempt_id"],
                    {
                        **body,
                        **_result_fields(result),
                        "source_result_ref": data["source_result_ref"],
                    },
                ),
            )

        uow = UnitOfWork(self.store, ctx, "attempt.settle")
        receipt = uow.execute(cb)
        if uow.did_commit and prepared:
            self._settle(
                ctx,
                prepared["attempt_id"],
                prepared["result"]["status"],
                prepared["result"],
                source_result_ref=prepared["source_ref"],
            )
        return receipt

    def attempt_settle_unobserved(self, ctx, payload, *, is_human: bool = False):
        """Give an unobservable attempt a reasoned terminal exit.

        Some executions can never be observed: no durable handle was recorded,
        the executor cannot cancel, and no trusted result principal will ever
        report. Such attempts stayed ``unknown`` forever and blocked task
        close/terminate. This records a *reasoned* terminal state while
        preserving the original unknown fact. It never claims the provider
        finished, never invents output, and never frees the root silently.

        Two doors, both narrow:

        * ``is_human`` — the trusted human entry verified the caller's
          interaction evidence for this very request; the human is the one
          asserting "this execution is not coming back";
        * ``trusted_settlement_principals`` — a constructor-level whitelist for
          automation that owns the executor (never a machine RPC caller).

        A machine caller can satisfy neither, so it cannot turn ``unknown`` into
        ``failed`` and reclaim the execution root.
        """
        require_scope(self.store, ctx.scope, "attempt.execute")
        if not isinstance(payload, Mapping):
            raise KernelError(invalid_input("attempt.settle_unobserved requires an object"))

        def cb(h):
            if not is_human and ctx.scope.principal_id not in self.trusted_settlement_principals:
                raise KernelError(
                    permission_denied(
                        "unobserved settlement requires a trusted settlement principal "
                        "or a verified human entry"
                    )
                )
            reason = str(payload.get("reason") or "").strip()
            if not reason:
                raise KernelError(
                    invalid_input("attempt.settle_unobserved requires a non-empty reason")
                )
            observations = payload.get("observation_attempts")
            if observations is not None and not isinstance(observations, list):
                raise KernelError(invalid_input("observation_attempts must be a list"))
            task_ref = payload.get("task_ref")
            if task_ref is not None and not isinstance(task_ref, Mapping):
                raise KernelError(invalid_input("task_ref must be an object reference"))
            raw = payload.get("attempt_ref")
            if not isinstance(raw, Mapping):
                raise KernelError(invalid_input("attempt_ref is required"))
            ref = ObjectRef.from_dict(raw)
            body, head = self._head(ref.object_id)
            if body is None or head is None:
                raise KernelError(reference_not_found("attempt not found"))
            if task_ref is not None and (body.get("task_ref") or {}).get("object_id") != (
                task_ref or {}
            ).get("object_id"):
                raise KernelError(invalid_input("attempt belongs to another task"))
            prior = body.get("status", "unknown")
            if flow.attempt_is_terminal(prior):
                raise KernelError(stale_revision("attempt is already terminal"))
            if body.get("execution_handle_id"):
                raise KernelError(
                    invalid_input(
                        "attempt has a durable execution handle; observe or cancel it instead"
                    )
                )
            # starting = the provider may have started; interrupted says so
            # honestly. unknown with no handle = nothing was ever observed
            # running, so failed-with-reason is the honest terminal.
            target = "interrupted" if prior == "starting" else "failed"
            if not flow.attempt_transition(prior, target):
                raise KernelError(
                    invalid_input(f"attempt state {prior!r} cannot exit as {target!r}")
                )
            record = {
                **body,
                "status": target,
                "unobserved_exit": {
                    "prior_status": prior,
                    "reason": reason,
                    "observation_attempts": list(observations or []),
                    "principal_id": ctx.scope.principal_id,
                    "settled_at": datetime.now(timezone.utc)
                    .replace(microsecond=0)
                    .isoformat()
                    .replace("+00:00", "Z"),
                },
            }
            if body.get("cancel_status") == "pending":
                # a cancel that could never be delivered cannot stay pending once
                # the attempt is terminal; keep it unknown, never "confirmed".
                record["cancel_status"] = "unknown"
            h.outcome.object_refs = (self._publish(h, "attempt", ref.object_id, record),)
            h.audit(
                "attempt.settle_unobserved",
                {
                    "attempt_id": ref.object_id,
                    "prior_status": prior,
                    "target_status": target,
                },
                object_refs=[h.outcome.object_refs[0].to_dict()],
            )

        return UnitOfWork(self.store, ctx, "attempt.settle_unobserved").execute(cb)
