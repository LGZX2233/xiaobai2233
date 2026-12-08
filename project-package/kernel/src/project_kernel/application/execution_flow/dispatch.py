"""Persistent dispatch batches, branch state and trusted host-event binding."""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any

from jsonschema import ValidationError

from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import CommandContext, ResolvedScope
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    capability_unavailable,
    invalid_input,
    reference_not_found,
    stale_revision,
)
from ...data.store.uow import UnitOfWork
from ...domain import flow
from ...domain.attempt.scope_boundary import ScopeBoundary
from ..design.references import exact
from ..security import require_scope
from ..work_dispatch_basis import require_work_dispatch_basis
from .dispatch_contracts import (
    DISPATCH_OBJECT_TYPES,
    DISPATCH_SCHEMA_VERSION,
    validate_dispatch_payload,
)
from .retry import retry_identity
from .service import ExecutionFlowContractService

_TERMINAL = frozenset({"settled", "rejected", "cancelled", "timeout", "failed", "unknown"})
_HOST_EVENTS = frozenset(
    {
        "acknowledged",
        "running",
        "collecting",
        "settled",
        "rejected",
        "cancelled",
        "cancel_unknown",
        "timeout",
        "failed",
        "unknown",
    }
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _ref_key(value: Mapping[str, Any]) -> tuple[str, str, str, str]:
    try:
        ref = ObjectRef.from_dict(value)
    except (KeyError, TypeError, ValueError) as exc:
        raise KernelError(invalid_input("invalid dispatch identity reference")) from exc
    return (ref.project_id, ref.object_type, ref.object_id, ref.revision_id)


class ExecutionFlowDispatchService:
    """Store dispatch state separately from packet, attempt and delivery facts."""

    def __init__(
        self,
        store,
        *,
        dispatch_adapter=None,
        trusted_host_principals: Mapping[str, Mapping[str, str]] | None = None,
    ):
        self.store = store
        self.contracts = ExecutionFlowContractService(store)
        self.dispatch_adapter = dispatch_adapter
        self.trusted_host_principals = {
            principal: dict(binding)
            for principal, binding in (trusted_host_principals or {}).items()
        }

    def _exact(self, raw: Mapping[str, Any], expected_type: str | None = None):
        ref, row = exact(self.store, raw, expected_type)
        if raw.get("digest") != row["digest"]:
            raise KernelError(
                artifact_digest_mismatch("dispatch exact reference digest differs from the stored revision")
            )
        return {**ref.to_dict(), "digest": row["digest"]}, ref, row

    def _prepared_branch_root(self, form_ref):
        bindings = getattr(self.dispatch_adapter, "dispatch_bindings", None)
        if bindings is None:
            return None
        from .task_form import FORM_OBJECT_TYPE

        _, _, row = self._exact(form_ref, FORM_OBJECT_TYPE)
        return bindings.validate_form(row["payload"])

    def _head(self, object_type: str, object_id: str):
        head = self.store.get_head(object_type, object_id, "current")
        if head is None:
            return None, None, None
        ref = ObjectRef(self.store.project_id, object_type, object_id, head["revision_id"])
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(reference_not_found("current dispatch revision is not readable"))
        return row["payload"], head, {**ref.to_dict(), "digest": row["digest"]}

    def _expected_head(self, ctx: CommandContext, object_type: str, object_id: str) -> str:
        matches = [item for item in ctx.expected_heads if (
                item.object_ref.project_id == self.store.project_id
                and item.object_ref.object_type == object_type
                and item.object_ref.object_id == object_id
                and item.pointer_name == "current"
            )]
        if len(matches) != 1:
            raise KernelError(invalid_input(f"one expected current head for {object_type}/{object_id} is required"))
        item = matches[0]
        head = self.store.get_head(object_type, object_id, "current")
        if head is None or head["revision_id"] != item.object_ref.revision_id:
            raise KernelError(stale_revision("expected branch revision differs from its current head"))
        return item.expected_head_version

    def _publish(self, handles, object_type: str, object_id: str, body: dict[str, Any], expected: str):
        head = self.store.get_head(object_type, object_id, "current")
        actual = str(head["head_version"]) if head else "0"
        if actual != expected:
            raise KernelError(stale_revision(f"expected head_version {expected}, actual {actual}"))
        parent = (
            ObjectRef(self.store.project_id, object_type, object_id, head["revision_id"])
            if head
            else None
        )
        ref = handles.records.append_revision(
            object_type, object_id, body, DISPATCH_SCHEMA_VERSION, parent
        )
        handles.records.publish_head(ref, "current", expected)
        row_digest = sha256_digest(body)
        return {**ref.to_dict(), "digest": row_digest}

    def _validate_baseline(self, raw: Mapping[str, Any], *, check_current=True, lifecycle_task_ref=None,
                           lifecycle_packet_ref=None):
        normalized, ref, row = self._exact(raw, "execution_flow_baseline")
        body = row["payload"]
        self.contracts._validate_refs(body)
        if check_current:
            self.contracts.assert_baseline_current(
                ref, lifecycle_task_ref=lifecycle_task_ref, lifecycle_packet_ref=lifecycle_packet_ref,
            )
        acceptance, _, _ = self._exact(body["acceptance_ref"], "execution_flow_acceptance")
        modules = [self._exact(item, "execution_flow_module")[0] for item in body["module_refs"]]
        return normalized, body, acceptance, modules

    def _verify_pinned(
        self, batch: Mapping[str, Any], branch: Mapping[str, Any] | None = None,
        *, check_current=True,
    ):
        self._exact(batch["task_form_ref"], "task")
        if check_current:
            task = ObjectRef.from_dict(batch["task_form_ref"])
            head = self.store.get_head("task", task.object_id, "current")
            if head is not None:
                live = self.store.get_revision(ObjectRef(task.project_id, "task", task.object_id, head["revision_id"]))
                if live is not None and flow.closed_is_terminal(live["payload"].get("phase")):
                    raise KernelError(invalid_input("a closed task cannot create or send dispatch work"))
        _, _, packet = self._exact(batch["design_packet_ref"], "execution_packet")
        task = ObjectRef.from_dict(batch["task_form_ref"])
        bound_packet = self.contracts.task_has_packet(batch["task_form_ref"])
        baseline_ref, baseline, acceptance_ref, modules = self._validate_baseline(
            batch["baseline_ref"], check_current=check_current,
            lifecycle_task_ref=task if branch is not None or bound_packet else None,
            lifecycle_packet_ref=batch["design_packet_ref"],
        )
        if check_current:
            require_work_dispatch_basis(self.store, task.object_id, packet["payload"])
        for raw in [batch["acceptance_ref"], *batch["module_refs"]]:
            self._exact(raw)
        for field, expected in (
            ("acceptance_ref", acceptance_ref),
            ("baseline_ref", baseline_ref),
        ):
            if _ref_key(batch[field]) != _ref_key(expected):
                raise KernelError(stale_revision(f"batch {field} differs from its pinned baseline"))
        if [_ref_key(ref) for ref in batch["module_refs"]] != [_ref_key(ref) for ref in modules]:
            raise KernelError(stale_revision("batch module references differ from its pinned baseline"))
        if branch is not None:
            for field in ("design_packet_ref", "baseline_ref", "acceptance_ref", "batch_ref"):
                self._exact(branch[field])
            for raw in branch["module_refs"]:
                self._exact(raw)
            if (
                not set(branch["scope"]["paths"]) <= set(baseline["scope"]["paths"])
                or not set(branch["scope"]["capabilities"])
                <= set(baseline["capabilities"])
            ):
                raise KernelError(stale_revision("branch scope exceeds its pinned baseline"))
            for field in ("design_packet_ref", "baseline_ref", "acceptance_ref"):
                if _ref_key(branch[field]) != _ref_key(batch[field]):
                    raise KernelError(stale_revision(f"branch {field} differs from its batch"))
            if [_ref_key(ref) for ref in branch["module_refs"]] != [
                _ref_key(ref) for ref in batch["module_refs"]
            ]:
                raise KernelError(stale_revision("branch module references differ from its batch"))
            from .task_form import FORM_OBJECT_TYPE, BranchTaskFormService

            if branch["task_form_ref"]["object_type"] == FORM_OBJECT_TYPE:
                form = BranchTaskFormService(self.store).validated_exact_payload(
                    branch["task_form_ref"], require_current=check_current, allow_task_phase_lineage=True
                )
                if (
                    _ref_key(form["task_ref"]) != _ref_key(batch["task_form_ref"])
                    or _ref_key(form["design_packet_ref"]) != _ref_key(batch["design_packet_ref"])
                    or _ref_key(form["baseline_ref"]) != _ref_key(batch["baseline_ref"])
                    or _ref_key(form["acceptance_ref"]) != _ref_key(batch["acceptance_ref"])
                    or [_ref_key(ref) for ref in form["module_refs"]]
                    != [_ref_key(ref) for ref in batch["module_refs"]]
                    or form["branch"]["branch_id"] != branch["branch_id"]
                    or form["branch"]["owner_principal"] != branch["owner_principal"]
                    or set(form["scope"]["paths"]) != set(branch["scope"]["paths"])
                    or set(form["scope"]["capabilities"])
                    != set(branch["scope"]["capabilities"])
                ):
                    raise KernelError(stale_revision("branch does not match its frozen task form"))
            elif _ref_key(branch["task_form_ref"]) != _ref_key(batch["task_form_ref"]):
                raise KernelError(stale_revision("legacy branch task reference differs from its batch"))
        return baseline

    def create_batch_from_forms(self, ctx: CommandContext, payload: Mapping[str, Any]):
        """Create planned branches pinned to individual immutable form revisions."""
        require_scope(self.store, ctx.scope, "dispatch.confirm")
        replay = UnitOfWork(self.store, ctx, "execution_flow.dispatch.create")._check_idempotency()
        if replay is not None:
            return replay
        if not isinstance(payload, Mapping) or set(payload) != {"batch_id", "form_refs"}:
            raise KernelError(invalid_input("dispatch create requires batch_id and form_refs"))
        form_refs = payload["form_refs"]
        if not isinstance(form_refs, list) or not form_refs:
            raise KernelError(invalid_input("form_refs must be a non-empty array"))

        from .task_form import BranchTaskFormService

        forms = []
        service = BranchTaskFormService(self.store)
        for raw in form_refs:
            body = service.validated_exact_payload(raw, require_current=True)
            forms.append((raw, body))
        first = forms[0][1]
        seen_branches: set[str] = set()
        shared_fields = ("task_ref", "design_packet_ref", "baseline_ref", "acceptance_ref")
        for _raw, body in forms:
            if any(_ref_key(body[field]) != _ref_key(first[field]) for field in shared_fields):
                raise KernelError(invalid_input("one dispatch batch must share task, design, baseline and acceptance"))
            if [_ref_key(ref) for ref in body["module_refs"]] != [
                _ref_key(ref) for ref in first["module_refs"]
            ]:
                raise KernelError(invalid_input("one dispatch batch must share module revisions"))
            branch_id = body["branch"]["branch_id"]
            if branch_id in seen_branches:
                raise KernelError(invalid_input("branch ids must be unique within a dispatch batch"))
            seen_branches.add(branch_id)

        legacy_batch_payload = {
            "batch_id": payload["batch_id"],
            "task_form_ref": first["task_ref"],
            "design_packet_ref": first["design_packet_ref"],
            "baseline_ref": first["baseline_ref"],
            "branches": [
                {
                    "branch_id": body["branch"]["branch_id"],
                    "owner_principal": body["branch"]["owner_principal"],
                    "scope": body["scope"],
                    "task_form_ref": raw,
                }
                for raw, body in forms
            ],
        }
        return self._create_batch(ctx, legacy_batch_payload, "execution_flow.dispatch.create")

    def create_batch(self, ctx: CommandContext, payload: Mapping[str, Any]):
        require_scope(self.store, ctx.scope, "execution_flow.dispatch.create")
        return self._create_batch(ctx, payload, "execution_flow.dispatch.batch.create")

    def _create_batch(self, ctx: CommandContext, payload: Mapping[str, Any], command_name: str):
        allowed = {
            "batch_id",
            "task_form_ref",
            "design_packet_ref",
            "baseline_ref",
            "branches",
        }
        if not isinstance(payload, Mapping) or set(payload) != allowed:
            raise KernelError(invalid_input("dispatch batch input has missing or unknown fields"))
        try:
            request = json.loads(json.dumps(dict(payload), ensure_ascii=False, allow_nan=False))
            batch_id = request["batch_id"]
            task_form_ref, task_ref, _ = self._exact(request["task_form_ref"], "task")
            packet_ref, _, _ = self._exact(request["design_packet_ref"], "execution_packet")
            baseline_ref, baseline, acceptance_ref, module_refs = self._validate_baseline(
                request["baseline_ref"],
                lifecycle_task_ref=task_ref if self.contracts.task_has_packet(task_form_ref) else None,
                lifecycle_packet_ref=packet_ref,
            )
            specs = request["branches"]
            if not isinstance(specs, list) or not specs:
                raise ValueError("branches must be a non-empty array")
            branch_ids: list[str] = []
            normalized_specs: list[dict[str, Any]] = []
            for item in specs:
                if not isinstance(item, dict) or set(item) not in (
                    {"branch_id", "owner_principal", "scope"},
                    {"branch_id", "owner_principal", "scope", "task_form_ref"},
                ):
                    raise ValueError("each branch requires branch_id, owner_principal and scope")
                if item["branch_id"] in branch_ids:
                    raise ValueError("branch ids must be unique within a batch")
                if not isinstance(item["scope"], dict) or set(item["scope"]) != {
                    "paths",
                    "capabilities",
                }:
                    raise ValueError("branch scope requires paths and capabilities")
                paths = item["scope"]["paths"]
                capabilities = item["scope"]["capabilities"]
                if (
                    not isinstance(paths, list)
                    or not all(isinstance(path, str) and path for path in paths)
                    or not set(paths) <= set(baseline["scope"]["paths"])
                    or not isinstance(capabilities, list)
                    or not all(isinstance(cap, str) and cap for cap in capabilities)
                    or not set(capabilities) <= set(baseline["capabilities"])
                ):
                    raise ValueError("branch scope cannot exceed the frozen baseline")
                branch_form_ref = item.get("task_form_ref", task_form_ref)
                if branch_form_ref["object_type"] == "execution_flow_branch_task_form":
                    from .task_form import BranchTaskFormService

                    form = BranchTaskFormService(self.store).validated_exact_payload(
                        branch_form_ref, require_current=True
                    )
                    if (
                        _ref_key(form["task_ref"]) != _ref_key(task_form_ref)
                        or _ref_key(form["design_packet_ref"]) != _ref_key(packet_ref)
                        or _ref_key(form["baseline_ref"]) != _ref_key(baseline_ref)
                        or form["branch"]["branch_id"] != item["branch_id"]
                        or form["branch"]["owner_principal"] != item["owner_principal"]
                        or set(form["scope"]["paths"]) != set(paths)
                        or set(form["scope"]["capabilities"]) != set(capabilities)
                    ):
                        raise ValueError("branch specification differs from its frozen task form")
                else:
                    self._exact(branch_form_ref, "task")
                branch_ids.append(item["branch_id"])
                normalized_specs.append({**item, "task_form_ref": branch_form_ref})
            now = _utc_now()
            batch = {
                "schema_version": DISPATCH_SCHEMA_VERSION,
                "kind": "DispatchBatch",
                "batch_id": batch_id,
                "created_by": ctx.scope.principal_id,
                "created_session_id": ctx.scope.session_id,
                "task_form_ref": task_form_ref,
                "design_packet_ref": packet_ref,
                "baseline_ref": baseline_ref,
                "acceptance_ref": acceptance_ref,
                "module_refs": module_refs,
                "branch_ids": branch_ids,
                "status": "planned",
                "created_at": now,
            }
            validate_dispatch_payload("batch", batch)
        except (ValidationError, ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input(f"invalid dispatch batch: {exc}")) from exc

        def write(handles):
            if self.store.get_head(DISPATCH_OBJECT_TYPES["batch"], batch_id, "current"):
                raise KernelError(stale_revision("dispatch batch id already exists"))
            self._verify_pinned(batch)
            self._require_batch_coverage(normalized_specs, acceptance_ref)
            prepared_roots = set()
            for spec in normalized_specs:
                root = self._prepared_branch_root(spec["task_form_ref"])
                if root is not None:
                    if root in prepared_roots:
                        raise KernelError(invalid_input("Native dispatch branches require distinct prepared strategy roots"))
                    prepared_roots.add(root)
            batch_ref = self._publish(
                handles, DISPATCH_OBJECT_TYPES["batch"], batch_id, batch, "0"
            )
            refs = [ObjectRef.from_dict(batch_ref)]
            for spec in normalized_specs:
                branch = {
                    "schema_version": DISPATCH_SCHEMA_VERSION,
                    "kind": "DispatchBranch",
                    "branch_id": spec["branch_id"],
                    "batch_id": batch_id,
                    "batch_ref": batch_ref,
                    "created_by": ctx.scope.principal_id,
                    "owner_principal": spec["owner_principal"],
                    "scope": spec["scope"],
                    "task_form_ref": spec["task_form_ref"],
                    "design_packet_ref": packet_ref,
                    "baseline_ref": baseline_ref,
                    "acceptance_ref": acceptance_ref,
                    "module_refs": module_refs,
                    "status": "planned",
                    "send_status": "not_started",
                    "send_key": None,
                    "last_sequence": 0,
                    "events": [],
                    "binding": None,
                    "cancel_status": "none",
                    "cancel_delivery": "not_requested",
                    "cancel_requested_by": None,
                    "cancel_requested_at": None,
                    "created_at": now,
                    "updated_at": now,
                }
                validate_dispatch_payload("branch", branch)
                self._verify_pinned(batch, branch)
                if self.store.get_head(DISPATCH_OBJECT_TYPES["branch"], spec["branch_id"], "current"):
                    raise KernelError(stale_revision("dispatch branch id already exists"))
                refs.append(
                    ObjectRef.from_dict(
                        self._publish(
                            handles,
                            DISPATCH_OBJECT_TYPES["branch"],
                            spec["branch_id"],
                            branch,
                            "0",
                        )
                    )
                )
            handles.outcome.object_refs = tuple(refs)
            handles.outcome.operation_id = batch_id
            handles.audit(
                "execution_flow.dispatch_batch_planned",
                {"batch_id": batch_id, "branch_ids": branch_ids},
                object_refs=[ref.to_dict() for ref in refs],
            )

        return UnitOfWork(self.store, ctx, command_name).execute(write)

    def _require_batch_coverage(self, specs, acceptance_ref):
        from .task_form import FORM_BATCH_SCHEMA_VERSION, FORM_OBJECT_TYPE

        forms = [self._exact(spec["task_form_ref"], FORM_OBJECT_TYPE)[2] for spec in specs
                 if spec["task_form_ref"]["object_type"] == FORM_OBJECT_TYPE]
        if not any(row["payload_schema"] == FORM_BATCH_SCHEMA_VERSION for row in forms):
            return
        acceptance = self._exact(acceptance_ref, "execution_flow_acceptance")[2]["payload"]
        required = {item["item_id"] for item in acceptance["items"] if item["required"]}
        covered = {item_id for row in forms for mapping in row["payload"]["requirement_mapping"]
                   if mapping["coverage"] == "current" for item_id in mapping["acceptance_item_ids"]}
        missing = sorted(required - covered)
        if missing:
            error = invalid_input(f"dispatch batch lacks required acceptance assignments: {', '.join(missing)}")
            raise KernelError(replace(error, related_refs=(ObjectRef.from_dict(acceptance_ref),)))

    def _load_batch(self, batch_id: str):
        body, _head, ref = self._head(DISPATCH_OBJECT_TYPES["batch"], batch_id)
        if body is None:
            raise KernelError(reference_not_found("dispatch batch not found"))
        validate_dispatch_payload("batch", body)
        return body, ref

    def _load_branch(self, batch: Mapping[str, Any], branch_id: str):
        if branch_id not in batch["branch_ids"]:
            raise KernelError(reference_not_found("branch is not part of this dispatch batch"))
        body, head, ref = self._head(DISPATCH_OBJECT_TYPES["branch"], branch_id)
        if body is None or body["batch_id"] != batch["batch_id"]:
            raise KernelError(reference_not_found("dispatch branch not found"))
        validate_dispatch_payload("branch", body)
        return body, head, ref

    def _write_branch(
        self,
        ctx,
        batch_id,
        branch_id,
        expected,
        command_kind,
        update,
        *,
        unit_of_work: UnitOfWork | None = None,
    ):
        def write(handles):
            batch, _ = self._load_batch(batch_id)
            branch, head, _ = self._load_branch(batch, branch_id)
            self._verify_pinned(batch, branch, check_current=False)
            actual = str(head["head_version"])
            if actual != expected:
                raise KernelError(stale_revision(f"expected head_version {expected}, actual {actual}"))
            updated = update(batch, dict(branch))
            if updated is None:
                current = self._head(DISPATCH_OBJECT_TYPES["branch"], branch_id)[2]
                handles.outcome.object_refs = (ObjectRef.from_dict(current),)
                handles.outcome.operation_id = branch_id
                return
            updated["updated_at"] = _utc_now()
            validate_dispatch_payload("branch", updated)
            ref = self._publish(
                handles, DISPATCH_OBJECT_TYPES["branch"], branch_id, updated, expected
            )
            handles.outcome.object_refs = (ObjectRef.from_dict(ref),)
            handles.outcome.operation_id = branch_id
            handles.audit(command_kind, {"batch_id": batch_id, "branch_id": branch_id}, object_refs=[ref])

        uow = unit_of_work or UnitOfWork(self.store, ctx, command_kind)
        return uow.execute(write)

    def dispatch(self, ctx: CommandContext, batch_id: str, branch_id: str):
        require_scope(self.store, ctx.scope, "execution_flow.dispatch.send")
        return self._dispatch(ctx, batch_id, branch_id)

    def send_command(self, ctx: CommandContext, payload: Mapping[str, Any]):
        require_scope(self.store, ctx.scope, "dispatch.confirm")
        return self._dispatch(ctx, payload["batch_id"], payload["branch_id"])

    @staticmethod
    def _assert_unsent_branch(branch):
        if branch["cancel_status"] != "none":
            raise KernelError(stale_revision("branch cancellation prevents sending"))
        if branch["status"] != "planned" or branch["send_status"] != "not_started":
            raise KernelError(stale_revision("branch already has a send intent"))

    def _send_host(self, branch):
        self._assert_unsent_branch(branch)
        host = self.trusted_host_principals.get(branch["owner_principal"])
        if not host or not host.get("host_id") or not host.get("provider_id"):
            raise KernelError(capability_unavailable("branch owner has no trusted host/provider binding"))
        self._prepared_branch_root(branch["task_form_ref"])
        return host

    def _dispatch(self, ctx: CommandContext, batch_id: str, branch_id: str):
        replay = UnitOfWork(self.store, ctx, "execution_flow.dispatch.send")._check_idempotency()
        if replay is not None:
            return replay
        if self.dispatch_adapter is None or not callable(getattr(self.dispatch_adapter, "send", None)):
            def unavailable(_handles):
                raise KernelError(capability_unavailable("no trusted host dispatch adapter is configured"))

            return UnitOfWork(self.store, ctx, "execution_flow.dispatch.send").execute(unavailable)

        expected = self._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], branch_id)
        send_key = "dispatch-" + sha256_digest(
            {"project_id": self.store.project_id, "batch_id": batch_id, "branch_id": branch_id}
        )[:48]
        prepared: dict[str, Any] = {}

        def intent(_batch, current):
            self._verify_pinned(_batch, current)
            host = self._send_host(current)
            prepared.update(branch=dict(current), target=current["owner_principal"], host=dict(host))
            current["send_status"] = "pending"
            current["send_key"] = send_key
            return current

        intent_uow = UnitOfWork(self.store, ctx, "execution_flow.dispatch_send_intent")
        intent_receipt = self._write_branch(
            ctx,
            batch_id,
            branch_id,
            expected,
            "execution_flow.dispatch_send_intent",
            intent,
            unit_of_work=intent_uow,
        )
        if intent_receipt.status != "accepted" or not intent_uow.did_commit:
            return intent_receipt

        branch = prepared["branch"]
        host = prepared["host"]
        target = prepared["target"]
        dispatch_body = {
            "batch_id": batch_id,
            "branch_id": branch_id,
            "task_form_ref": branch["task_form_ref"],
            "design_packet_ref": branch["design_packet_ref"],
            "baseline_ref": branch["baseline_ref"],
            "acceptance_ref": branch["acceptance_ref"],
            "module_refs": branch["module_refs"],
            "scope": branch["scope"],
        }
        try:
            response = self.dispatch_adapter.send(
                dispatch_body,
                idempotency_key=send_key,
                target_principal=target,
            )
            confirmed = (
                isinstance(response, Mapping)
                and response.get("host_id") == host["host_id"]
                and response.get("provider_id") == host["provider_id"]
                and isinstance(response.get("session_id"), str)
                and bool(response["session_id"])
            )
        except Exception:
            response = None
            confirmed = False
        sent = self._finish_send(
            ctx,
            batch_id,
            branch_id,
            send_key,
            host,
            response if confirmed else None,
        )
        consume_after_send = getattr(self.dispatch_adapter, "consume_after_send", None)
        if confirmed and sent.status == "accepted" and consume_after_send is not None:
            consume_after_send(self, batch_id, branch_id)
        return intent_receipt

    def start_attempt(self, ctx, batch_id, branch_id, payload, *, attempts):
        """Opt-in internal entry; branch binding and attempt intent commit together."""
        require_scope(self.store, ctx.scope, "execution_flow.host.event")
        if attempts.store is not self.store:
            raise KernelError(invalid_input("attempt service must use the same project store"))
        bound_ctx = CommandContext(
            ctx.scope, ctx.command_id, ctx.idempotency_key,
            sha256_digest({
                "operation": "execution_flow.attempt.start", "input_hash": ctx.input_hash,
                "batch_id": batch_id, "branch_id": branch_id, "payload": payload,
                "session_id": ctx.scope.session_id,
            }),
            ctx.expected_heads,
        )
        return attempts.attempt_start_scoped(
            bound_ctx, payload, binding=_DispatchAttemptBinding(self, batch_id, branch_id)
        )

    def reconcile_send(self, ctx: CommandContext, batch_id: str, branch_id: str):
        """Query an existing handoff only; never retry an uncertain send."""
        require_scope(self.store, ctx.scope, "execution_flow.dispatch.send")
        return self._reconcile_send(ctx, batch_id, branch_id)

    def _reconcile_send(self, ctx: CommandContext, batch_id: str, branch_id: str):
        expected = self._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], branch_id)
        prepared = {}

        def observe(_batch, branch):
            if branch["send_status"] not in {"pending", "unknown"} or not branch["send_key"]:
                raise KernelError(invalid_input("branch has no uncertain send to reconcile"))
            host = self.trusted_host_principals.get(branch["owner_principal"])
            if not host or not callable(getattr(self.dispatch_adapter, "query_send", None)):
                raise KernelError(capability_unavailable("trusted handoff query is unavailable"))
            prepared.update(branch=branch, host=dict(host))
            return None

        uow = UnitOfWork(self.store, ctx, "execution_flow.dispatch_send_observe")
        receipt = self._write_branch(
            ctx, batch_id, branch_id, expected, "execution_flow.dispatch_send_observe",
            observe, unit_of_work=uow,
        )
        if receipt.status != "accepted" or not uow.did_commit:
            return receipt
        branch, host = prepared["branch"], prepared["host"]
        try:
            response = self.dispatch_adapter.query_send(
                idempotency_key=branch["send_key"], target_principal=branch["owner_principal"],
            )
            if not (
                isinstance(response, Mapping)
                and response.get("host_id") == host.get("host_id")
                and response.get("provider_id") == host.get("provider_id")
                and isinstance(response.get("session_id"), str) and response["session_id"]
            ):
                response = None
        except Exception:
            response = None
        self._finish_send(
            ctx, batch_id, branch_id, branch["send_key"], host, response,
            recovery=True, expected=expected,
        )
        return receipt

    def reconcile_command(self, ctx: CommandContext, payload: Mapping[str, Any]):
        """Observe the original send or bound attempt; never consume a branch."""
        require_scope(self.store, ctx.scope, "dispatch.confirm")
        replay = UnitOfWork(self.store, ctx, "execution_flow.dispatch.reconcile")._check_idempotency()
        if replay is not None:
            return replay
        batch_id, branch_id = payload["batch_id"], payload["branch_id"]
        batch, _ = self._load_batch(batch_id)
        branch, head, _ = self._load_branch(batch, branch_id)
        expected = self._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], branch_id)
        if str(head["head_version"]) != expected:
            raise KernelError(stale_revision("branch changed before reconciliation"))
        if branch["send_status"] in {"pending", "unknown"}:
            return self._reconcile_send(ctx, batch_id, branch_id)
        adapter = self.dispatch_adapter
        if branch.get("attempt_intent_ref") and callable(getattr(adapter, "reconcile", None)):
            adapter.reconcile(self, batch_id, branch_id, idempotency_key="reconcile-" + ctx.idempotency_key)
        elif callable(getattr(adapter, "observe", None)):
            adapter.observe(self, batch_id, branch_id)
        else:
            raise KernelError(capability_unavailable("trusted host observation is unavailable"))

        def recorded(handles):
            _body, _head, ref = self._head(DISPATCH_OBJECT_TYPES["branch"], branch_id)
            handles.outcome.object_refs = (ObjectRef.from_dict(ref),)
            handles.outcome.operation_id = branch_id
            handles.audit("execution_flow.dispatch_observed", object_refs=[ref])

        return UnitOfWork(self.store, ctx, "execution_flow.dispatch.reconcile").execute(recorded)

    def consume_unavailability(self, scope: ResolvedScope) -> tuple[str, str] | None:
        """Check the composed adapter and the authenticated consumer's scope."""
        adapter = self.dispatch_adapter
        adapter_scope = getattr(adapter, "scope", None)
        if adapter_scope is None or not callable(getattr(adapter, "consume", None)):
            return "not_configured", "no trusted host consumer is configured"
        binding = self.trusted_host_principals.get(adapter_scope.principal_id)
        if not binding or getattr(adapter, "host", None) != binding:
            return "not_configured", "the host consumer has no matching trusted binding"
        if (
            adapter_scope.principal_id != scope.principal_id
            or adapter_scope.project_id != scope.project_id
            or adapter_scope.store_id != scope.store_id
            or adapter_scope.mode != scope.mode
            or not scope.session_id
            or adapter_scope.session_id != scope.session_id
            # Host event authority is granted only by trusted adapter composition;
            # every other adapter capability must belong to this authenticated caller.
            or not (set(adapter_scope.capabilities) - {"execution_flow.host.event"}) <= set(scope.capabilities)
        ):
            return "not_authorized", "consume requires the configured trusted host scope and session"
        return None

    def consume_command(self, ctx: CommandContext, payload: Mapping[str, Any]):
        """Explicit trusted-host entry; browser/operator identities cannot consume."""
        require_scope(self.store, ctx.scope, "attempt.execute")
        blocker = self.consume_unavailability(ctx.scope)
        if blocker is not None:
            raise KernelError(capability_unavailable(blocker[1]))
        adapter = self.dispatch_adapter
        replay = UnitOfWork(self.store, ctx, "execution_flow.host.consume")._check_idempotency()
        if replay is not None:
            return replay
        batch_id, branch_id = payload["batch_id"], payload["branch_id"]
        for field, kind in (("packet_ref", "execution_packet"), ("execution_root_ref", "execution_root")):
            self._exact(payload[field], kind)
        attempt_payload = {
            "packet_ref": ObjectRef.from_dict(payload["packet_ref"]).to_dict(),
            "strategy_id": payload["strategy_id"],
            "execution_root_ref": ObjectRef.from_dict(payload["execution_root_ref"]).to_dict(),
        }
        adapter.consume(self, batch_id, branch_id, attempt_payload)

        def recorded(handles):
            _body, _head, ref = self._head(DISPATCH_OBJECT_TYPES["branch"], branch_id)
            handles.outcome.object_refs = (ObjectRef.from_dict(ref),)
            handles.outcome.operation_id = branch_id
            handles.audit("execution_flow.host_consumed", object_refs=[ref])

        return UnitOfWork(self.store, ctx, "execution_flow.host.consume").execute(recorded)

    def _finish_send(
        self, ctx, batch_id, branch_id, send_key, host, response, *, recovery=False, expected=None,
    ):
        token = sha256_digest({"send_key": send_key, "response": response, "recovery": recovery,
                               "observation": ctx.idempotency_key if recovery else None})
        key = "flow-send-" + token[:48]
        derived = CommandContext(
            ctx.scope,
            "cmd-" + token[:24],
            key,
            sha256_digest({"send_key": send_key, "response": response}),
        )

        def update(_batch, branch):
            allowed = {"pending", "unknown"} if recovery else {"pending"}
            if branch["send_key"] != send_key or branch["send_status"] not in allowed:
                raise KernelError(stale_revision("send result no longer matches the durable intent"))
            now = _utc_now()
            if response is None:
                event_type = "send_unknown"
                branch["send_status"] = "unknown"
            else:
                event_type = "sent"
                branch["send_status"] = "sent"
                branch["status"] = "sent"
                branch["binding"] = {
                    "host_id": host["host_id"],
                    "provider_id": host["provider_id"],
                    "session_id": response["session_id"],
                    "attempt_ref": None,
                    "execution_handle_id": None,
                    "attempt_epoch": None,
                    "execution_root_ref": None,
                }
            branch["events"].append(
                {
                    "event_id": ("send-observe-" + token[:24]) if recovery else "send-" + sha256_digest(send_key)[:24],
                    "idempotency_key": send_key,
                    "sequence": 0,
                    "event_type": event_type,
                    "principal_id": ctx.scope.principal_id,
                    "host_id": host["host_id"],
                    "session_id": response["session_id"] if response else None,
                    "payload_digest": sha256_digest({"response": response}),
                    "disposition": "applied",
                    "observed_at": now,
                }
            )
            return branch

        # send_unknown has no authenticated destination session; store a stable marker
        # only in the event and keep the public branch status planned.
        return self._write_branch(
            derived,
            batch_id,
            branch_id,
            expected if expected is not None else str(
                self.store.get_head(DISPATCH_OBJECT_TYPES["branch"], branch_id, "current")["head_version"]
            ),
            "execution_flow.dispatch_send_result",
            update,
        )

    def record_host_event(
        self,
        ctx: CommandContext,
        batch_id: str,
        branch_id: str,
        event: Mapping[str, Any],
    ):
        require_scope(self.store, ctx.scope, "execution_flow.host.event")
        allowed = {"event_id", "idempotency_key", "sequence", "event_type", "attempt_ref", "execution_root_ref"}
        if not isinstance(event, Mapping) or set(event) - allowed or not {
            "event_id",
            "idempotency_key",
            "sequence",
            "event_type",
        } <= set(event):
            raise KernelError(invalid_input("host event has missing or unknown fields"))
        try:
            request = json.loads(json.dumps(dict(event), ensure_ascii=False, allow_nan=False))
            if (
                not isinstance(request["sequence"], int)
                or isinstance(request["sequence"], bool)
                or request["sequence"] < 1
                or request["event_type"] not in _HOST_EVENTS
            ):
                raise ValueError("host event sequence or type is invalid")
            for field, expected in (("attempt_ref", "attempt"), ("execution_root_ref", "execution_root")):
                if field in request:
                    self._exact(request[field], expected)
        except (ValueError, TypeError, KeyError, ValidationError) as exc:
            raise KernelError(invalid_input(f"invalid host event: {exc}")) from exc

        principal = ctx.scope.principal_id
        host = self.trusted_host_principals.get(principal)
        session_id = ctx.scope.session_id
        if not host or not isinstance(session_id, str) or not session_id:
            raise KernelError(invalid_input("host event requires a trusted host principal and session"))
        event_digest = sha256_digest(request)
        expected = self._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], branch_id)

        def update(batch, branch):
            self._verify_pinned(batch, branch, check_current=False)
            if branch["status"] not in {"sent", "acknowledged", "running", "collecting"} and branch["status"] not in _TERMINAL:
                raise KernelError(stale_revision("branch is not awaiting host events"))
            binding = branch["binding"]
            if (
                binding is None
                or binding["host_id"] != host.get("host_id")
                or binding["provider_id"] != host.get("provider_id")
                or binding["session_id"] != session_id
                or branch["owner_principal"] != principal
            ):
                raise KernelError(invalid_input("host principal/session does not match the branch binding"))

            prior_id = next((item for item in branch["events"] if item["event_id"] == request["event_id"]), None)
            prior_key = next(
                (item for item in branch["events"] if item["idempotency_key"] == request["idempotency_key"]),
                None,
            )
            if prior_id or prior_key:
                prior = prior_id or prior_key
                if (
                    prior["payload_digest"] != event_digest
                    or prior["event_id"] != request["event_id"]
                    or prior["idempotency_key"] != request["idempotency_key"]
                ):
                    raise KernelError(invalid_input("host event identity was reused with different content"))
                return None

            sequence = request["sequence"]
            disposition = "applied"
            event_type = request["event_type"]
            if "attempt_ref" in request or "execution_root_ref" in request:
                attempt, _, intent_ref = self._bound_attempt(batch, branch, host)
                if ("attempt_ref" in request
                        and request["attempt_ref"]["object_id"] != intent_ref["object_id"]):
                    raise KernelError(invalid_input("host event belongs to another branch's attempt"))
                if ("execution_root_ref" in request
                        and _ref_key(request["execution_root_ref"]) != _ref_key(attempt["execution_root_ref"])):
                    raise KernelError(invalid_input("host event belongs to another execution root"))
            if sequence > branch["last_sequence"] + 1:
                raise KernelError(stale_revision("host event sequence has a gap; wait for the missing event"))
            if sequence <= branch["last_sequence"] or branch["status"] in _TERMINAL:
                disposition = "late_ignored"
            else:
                self._apply_host_transition(batch, branch, request, host)
                branch["last_sequence"] = sequence
            if event_type == "cancelled" and disposition == "applied":
                branch["cancel_status"] = "confirmed"
            if event_type == "cancel_unknown" and disposition == "applied":
                branch["cancel_status"] = "unknown"
            branch["events"].append(
                {
                    "event_id": request["event_id"],
                    "idempotency_key": request["idempotency_key"],
                    "sequence": sequence,
                    "event_type": event_type,
                    "principal_id": principal,
                    "host_id": host["host_id"],
                    "session_id": session_id,
                    "payload_digest": event_digest,
                    "disposition": disposition,
                    "observed_at": _utc_now(),
                }
            )
            return branch

        return self._write_branch(
            ctx,
            batch_id,
            branch_id,
            expected,
            "execution_flow.host_event_recorded",
            update,
        )

    def _bound_attempt(self, batch, branch, host):
        raw = branch.get("attempt_intent_ref")
        if raw is None:
            raise KernelError(invalid_input("branch has no atomic attempt intent binding"))
        intent_ref, _, intent_row = self._exact(raw, "attempt")
        intent = intent_row["payload"]
        current, _head, current_ref = self._head("attempt", intent_ref["object_id"])
        if current is None:
            raise KernelError(reference_not_found("bound attempt is missing"))
        identity = (
            "attempt_id", "dispatch_batch_id", "dispatch_branch_id", "dispatch_branch_ref",
            "dispatch_scope_digest", "dispatch_effective_scope", "dispatch_effective_scope_digest",
            "dispatch_baseline_ref", "dispatch_principal_id", "dispatch_session_id",
            "dispatch_network_policy_ref", "provider_id", "epoch", "packet_ref", "task_ref",
            "execution_root_ref",
        )
        if any(field not in intent or current.get(field) != intent[field] for field in identity):
            raise KernelError(stale_revision("current attempt identity differs from its atomic intent"))
        for field in ("retry_of_attempt_ref", "retry_ref"):
            if current.get(field) != intent.get(field):
                raise KernelError(stale_revision("current attempt retry association differs from its atomic intent"))
        branch_ref, _, _ = self._exact(intent["dispatch_branch_ref"], DISPATCH_OBJECT_TYPES["branch"])
        effective = intent["dispatch_effective_scope"]
        if (
            intent_row["principal_id"] != branch["owner_principal"]
            or intent["dispatch_principal_id"] != branch["owner_principal"]
            or intent["dispatch_session_id"] != branch["binding"]["session_id"]
            or intent["dispatch_batch_id"] != batch["batch_id"]
            or intent["dispatch_branch_id"] != branch["branch_id"]
            or branch_ref["object_id"] != branch["branch_id"]
            or intent["dispatch_scope_digest"] != sha256_digest(branch["scope"])
            or intent["dispatch_effective_scope_digest"] != sha256_digest(effective)
            or intent["provider_id"] != host.get("provider_id")
            or _ref_key(intent["dispatch_baseline_ref"]) != _ref_key(batch["baseline_ref"])
            or _ref_key(intent["packet_ref"]) != _ref_key(batch["design_packet_ref"])
            or _ref_key(intent["task_ref"]) != _ref_key(batch["task_form_ref"])
        ):
            raise KernelError(invalid_input("attempt does not match the trusted branch/scope/session binding"))
        self._exact(intent["dispatch_network_policy_ref"])
        return current, current_ref, intent_ref

    def _attempt_snapshot(self, batch, branch, host, event=None):
        binding = branch["binding"]
        if event is not None and event.get("event_type") == "acknowledged":
            if not {"attempt_ref", "execution_root_ref"} <= event.keys():
                raise KernelError(invalid_input("acknowledgement must bind an exact attempt and execution root"))
            event_ref, _, _ = self._exact(event["attempt_ref"], "attempt")
            root_ref_dict, _root_ref, root_row = self._exact(event["execution_root_ref"], "execution_root")
            attempt, current_ref, intent_ref = self._bound_attempt(batch, branch, host)
            if _ref_key(event_ref) not in {_ref_key(intent_ref), _ref_key(current_ref)}:
                raise KernelError(stale_revision("ACK must reference the atomic intent or current attempt"))
            if _ref_key(attempt.get("execution_root_ref", {})) != _ref_key(root_ref_dict):
                raise KernelError(invalid_input("attempt root does not match the acknowledged root"))
            root = root_row["payload"]
            if _ref_key(root.get("task_ref", {})) != _ref_key(attempt["task_ref"]):
                raise KernelError(invalid_input("execution root belongs to another task"))
            if attempt.get("provider_id") != host.get("provider_id"):
                raise KernelError(invalid_input("attempt provider does not match the trusted host binding"))
            if (
                attempt.get("status") not in {"starting", "running", "unknown"}
                and not flow.attempt_is_terminal(attempt.get("status"))
            ):
                raise KernelError(invalid_input("attempt is not awaiting host acknowledgement"))
            handle = attempt.get("execution_handle_id")
            binding.update(
                attempt_ref=current_ref,
                execution_root_ref=root_ref_dict,
                execution_handle_id=handle,
                attempt_epoch=attempt.get("epoch"),
            )
            return

        if binding.get("attempt_ref") is None:
            if event and event["event_type"] in {"running", "collecting", "settled", "cancelled"}:
                raise KernelError(invalid_input("branch has no acknowledged attempt binding"))
            return None
        attempt, current_ref, _ = self._bound_attempt(batch, branch, host)
        if (
            attempt.get("dispatch_branch_id") != branch["branch_id"]
            or attempt.get("dispatch_scope_digest") != sha256_digest(branch["scope"])
            or attempt.get("provider_id") != binding["provider_id"]
            or attempt.get("epoch") != binding["attempt_epoch"]
            or _ref_key(attempt.get("packet_ref", {})) != _ref_key(batch["design_packet_ref"])
            or _ref_key(attempt.get("task_ref", {})) != _ref_key(batch["task_form_ref"])
            or _ref_key(attempt.get("execution_root_ref", {})) != _ref_key(binding["execution_root_ref"])
        ):
            raise KernelError(stale_revision("current attempt identity differs from the acknowledged branch binding"))
        expected_type = event.get("event_type") if event else None
        if expected_type == "running":
            handle = attempt.get("execution_handle_id")
            if attempt.get("status") != "running" or not handle:
                raise KernelError(invalid_input("running requires a persisted provider handle and running attempt"))
            if binding["execution_handle_id"] not in {None, handle}:
                raise KernelError(stale_revision("provider handle differs from the branch binding"))
            binding["execution_handle_id"] = handle
            binding["attempt_ref"] = current_ref
        elif expected_type in {"collecting", "settled"}:
            if not flow.attempt_is_terminal(attempt.get("status")):
                raise KernelError(invalid_input(f"{expected_type} requires a terminal K-EXECUTION attempt"))
            if binding["execution_handle_id"] and attempt.get("execution_handle_id") != binding["execution_handle_id"]:
                raise KernelError(stale_revision("terminal attempt handle differs from the branch binding"))
            binding["attempt_ref"] = current_ref
        elif expected_type == "cancelled":
            if attempt.get("status") != "cancelled":
                raise KernelError(invalid_input("cancellation is unconfirmed by the bound attempt"))
            binding["attempt_ref"] = current_ref
        return attempt

    def _apply_host_transition(self, batch, branch, event, host):
        event_type = event["event_type"]
        state = branch["status"]
        transitions = {
            "acknowledged": {"sent"},
            "running": {"acknowledged"},
            "collecting": {"acknowledged", "running"},
            "settled": {"collecting"},
            "rejected": {"sent", "acknowledged"},
            "timeout": {"sent", "acknowledged", "running", "collecting"},
            "failed": {"sent", "acknowledged", "running", "collecting"},
            "cancelled": {"sent", "acknowledged", "running", "collecting"},
            "cancel_unknown": {"sent", "acknowledged", "running", "collecting"},
            "unknown": {"sent", "acknowledged", "running", "collecting"},
        }
        if state not in transitions[event_type]:
            raise KernelError(invalid_input(f"host event {event_type} is invalid from branch state {state}"))
        if event_type == "acknowledged":
            self._attempt_snapshot(batch, branch, host, event)
        elif event_type in {"running", "collecting", "settled", "cancelled"}:
            if event_type == "cancelled" and branch["cancel_status"] not in {"pending", "unknown"}:
                raise KernelError(invalid_input("host cancellation confirmation has no pending request"))
            self._attempt_snapshot(batch, branch, host, event)
        elif event_type in {"rejected", "failed", "timeout", "unknown"} and branch.get("attempt_intent_ref"):
            attempt, _, _ = self._bound_attempt(batch, branch, host)
            if not flow.attempt_is_terminal(attempt.get("status")):
                raise KernelError(invalid_input("host outcome cannot close an active K-EXECUTION attempt"))
        elif event_type == "cancel_unknown" and branch["cancel_status"] != "pending":
            raise KernelError(invalid_input("host cancellation uncertainty has no pending request"))
        if event_type == "cancel_unknown":
            branch["cancel_status"] = "unknown"
            return
        if event_type == "cancelled":
            branch["cancel_status"] = "confirmed"
        if event_type == "unknown" and branch["cancel_status"] == "pending":
            branch["cancel_status"] = "unknown"
        branch["status"] = event_type

    def request_cancel(self, ctx: CommandContext, batch_id: str, branch_id: str):
        require_scope(self.store, ctx.scope, "execution_flow.dispatch.cancel")
        expected = self._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], branch_id)
        prepared = {}

        def update(_batch, branch):
            if branch["status"] in _TERMINAL:
                raise KernelError(invalid_input("terminal branch cannot be cancelled"))
            if branch["send_status"] in {"pending", "unknown"}:
                raise KernelError(stale_revision("send outcome is pending; reconcile before cancellation"))
            if branch["cancel_delivery"] == "requested" or branch["cancel_status"] == "unknown":
                return None
            configured = callable(getattr(self.dispatch_adapter, "cancel", None)) and branch["binding"] is not None
            if branch["cancel_status"] == "pending" and not configured:
                return None
            if configured:
                prepared.update(branch=dict(branch))
            branch["cancel_status"] = "pending"
            branch["cancel_delivery"] = "requested" if configured else "not_configured"
            branch["cancel_requested_by"] = ctx.scope.principal_id
            branch["cancel_requested_at"] = _utc_now()
            return branch

        uow = UnitOfWork(self.store, ctx, "execution_flow.dispatch_cancel_pending")
        receipt = self._write_branch(
            ctx,
            batch_id,
            branch_id,
            expected,
            "execution_flow.dispatch_cancel_pending",
            update,
            unit_of_work=uow,
        )
        if receipt.status == "accepted" and uow.did_commit and prepared:
            branch = prepared["branch"]
            cancel_key = "cancel-" + sha256_digest({
                "project_id": self.store.project_id, "batch_id": batch_id,
                "branch_id": branch_id, "send_key": branch["send_key"],
            })[:48]
            try:
                self.dispatch_adapter.cancel(
                    {"batch_id": batch_id, "branch_id": branch_id, "send_key": branch["send_key"],
                     "binding": branch["binding"], "attempt_intent_ref": branch.get("attempt_intent_ref")},
                    idempotency_key=cancel_key, target_principal=branch["owner_principal"],
                )
            except Exception:
                # Requested is durable before delivery; recovery observes the bound
                # attempt, never infers a stop or repeats this uncertain effect.
                pass
        return receipt

    def read(self, scope: ResolvedScope, batch_id: str) -> dict[str, Any]:
        require_scope(self.store, scope, "project.read")
        batch, batch_ref = self._load_batch(batch_id)
        branches = []
        for branch_id in batch["branch_ids"]:
            branch, _head, branch_ref = self._load_branch(batch, branch_id)
            self._verify_pinned(batch, branch, check_current=False)
            branches.append({"object_ref": branch_ref, "payload": branch})
        try:
            task = batch["task_form_ref"]
            self._validate_baseline(
                batch["baseline_ref"],
                lifecycle_task_ref=ObjectRef.from_dict(task) if self.contracts.task_has_packet(task) else None,
                lifecycle_packet_ref=batch["design_packet_ref"],
            )
            baseline_state = "current"
        except KernelError as exc:
            if exc.error.code != stale_revision("").code:
                raise
            baseline_state = "stale/replan_required"
        return {
            "object_ref": batch_ref, "payload": batch, "branches": branches,
            "baseline_state": baseline_state,
        }


class _DispatchAttemptBinding:
    """Trusted callback consumed inside K-EXECUTION's starting transaction."""

    def __init__(self, service, batch_id, branch_id):
        self.service = service
        self.batch_id = batch_id
        self.branch_id = branch_id

    def prepare(self, ctx, packet_ref, packet, root_ref, root, caps):
        service = self.service
        batch, _ = service._load_batch(self.batch_id)
        branch, head, branch_ref = service._load_branch(batch, self.branch_id)
        service._verify_pinned(batch, branch)
        expected = service._expected_head(ctx, DISPATCH_OBJECT_TYPES["branch"], self.branch_id)
        if str(head["head_version"]) != expected:
            raise KernelError(stale_revision("branch changed before attempt start"))
        host = service.trusted_host_principals.get(ctx.scope.principal_id)
        target = branch["binding"]
        if (
            branch["status"] != "sent" or branch["send_status"] != "sent"
            or branch["cancel_status"] != "none" or branch.get("attempt_intent_ref")
            or branch["owner_principal"] != ctx.scope.principal_id
            or not host or not target
            or not ctx.scope.session_id or target["session_id"] != ctx.scope.session_id
            or target["host_id"] != host.get("host_id")
            or target["provider_id"] != host.get("provider_id")
            or caps.provider_id != host.get("provider_id")
        ):
            raise KernelError(invalid_input("attempt start requires the trusted sent branch/session/provider"))
        if (
            _ref_key(packet_ref.to_dict()) != _ref_key(batch["design_packet_ref"])
            or _ref_key(packet["task_ref"]) != _ref_key(batch["task_form_ref"])
        ):
            raise KernelError(invalid_input("attempt packet/task differs from the dispatch form"))
        from ..attempt.integration_inputs import INPUT_MANIFEST
        from .task_form import FORM_OBJECT_TYPE, BranchTaskFormService

        bindings = getattr(service.dispatch_adapter, "dispatch_bindings", None)
        integration_inputs_ref = None
        if branch["task_form_ref"]["object_type"] == FORM_OBJECT_TYPE:
            form = BranchTaskFormService(service.store).validated_exact_payload(
                branch["task_form_ref"], require_current=True, allow_task_phase_lineage=True
            )
            if bindings is not None:
                bindings.validate_form(form)
                integration_inputs_ref = next((raw for raw in form["source_refs"]
                                               if raw["object_type"] == INPUT_MANIFEST), None)
            execution = form["execution_contract"]
            if (root.get("strategy_id") != execution["strategy_id"]
                    or _ref_key(root_ref.to_dict()) != _ref_key(execution["execution_root_ref"])):
                raise KernelError(invalid_input("attempt strategy/root differs from the frozen handoff"))
        elif bindings is not None:
            raise KernelError(invalid_input("Native dispatch requires a frozen branch task form"))
        policy_ref, policy_row = exact(service.store, packet["scope"]["network_policy_ref"])
        boundary = ScopeBoundary(root["path"], branch_scope=branch["scope"], packet_scope=packet["scope"])
        self.branch, self.expected = branch, expected
        identity = {
            "dispatch_batch_id": self.batch_id,
            "dispatch_branch_id": self.branch_id,
            "dispatch_branch_ref": branch_ref,
            "dispatch_baseline_ref": batch["baseline_ref"],
            "dispatch_scope_digest": sha256_digest(branch["scope"]),
            "dispatch_effective_scope": boundary.description,
            "dispatch_effective_scope_digest": boundary.digest,
            "dispatch_principal_id": ctx.scope.principal_id,
            "dispatch_session_id": ctx.scope.session_id,
            "dispatch_network_policy_ref": {**policy_ref.to_dict(), "digest": policy_row["digest"]},
            **retry_identity(service.store, self.branch_id, branch["task_form_ref"], root_ref),
        }
        if integration_inputs_ref is not None:
            identity["integration_inputs_ref"] = integration_inputs_ref
        return identity, boundary

    def record_intent(self, handles, attempt_ref, body):
        branch = {**self.branch, "attempt_intent_ref": {
            **attempt_ref.to_dict(), "digest": sha256_digest(body),
        }, "updated_at": _utc_now()}
        validate_dispatch_payload("branch", branch)
        self.service._publish(
            handles, DISPATCH_OBJECT_TYPES["branch"], self.branch_id, branch, self.expected
        )
        handles.audit("execution_flow.attempt_bound", {
            "batch_id": self.batch_id, "branch_id": self.branch_id,
            "attempt_ref": attempt_ref.to_dict(),
        })
