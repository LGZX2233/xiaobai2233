"""Immutable requirements, complete execution packets and bounded data rules.

Public methods own authorization (``require_scope``) plus their own
``UnitOfWork``. The same per-command bodies are exposed as transaction-internal
ops (:meth:`DesignService.run_op`) so ``records.commit_batch`` can execute
several commands inside one shared UoW / commit_seq without duplicating any
business rule. Ops only ever run on a caller-provided ``Handles`` bound to the
already-open transaction; they never open, commit or roll back a transaction
themselves.
"""

from __future__ import annotations

import uuid
from typing import Any, Callable

from ...contracts import TaskPhase, sha256_digest
from ...contracts.dto import CommandContext, Condition, ObjectRef
from ...contracts.errors import (
    KernelError,
    invalid_input,
    permission_denied,
    required_fact_unknown,
    snapshot_changed,
    stale_revision,
    unsupported_command,
)
from ...data.queries.service import QueryService
from ...data.store.store import Store
from ...data.store.uow import Handles, UnitOfWork
from ...domain import flow
from ...domain.design.rules import DataRule, evaluate_rules
from ..output_records import validate_packet_outputs
from ..security import require_scope
from ..work_dispatch_basis import require_work_dispatch_basis
from .dispatch_snapshot import require_latest_dispatch_draft
from .references import checked_payload, current, exact, ready_environment, validate_refs


def _new_id(kind):
    return f"{kind}-{uuid.uuid4().hex[:12]}"


_RULE_PATHS = frozenset(
    {
        "task.phase",
        "task.mode",
        "packet.mode",
        "mode",
        "scope.required_sandbox_level",
        "environment.status",
        "provider.supported_sandbox_level",
        "provider.can_cancel",
    }
)


def _condition(raw):
    if "all" in raw:
        return Condition(all=tuple(_condition(x) for x in raw["all"]))
    if "any" in raw:
        return Condition(any=tuple(_condition(x) for x in raw["any"]))
    if "not" in raw:
        return Condition(not_=_condition(raw["not"]))
    if raw.get("path") not in _RULE_PATHS:
        raise KernelError(invalid_input("fact path is not declared by the kernel"))
    return Condition(path=raw["path"], operator=raw["operator"], value=raw["value"])


def _rules(raws):
    return [
        DataRule(r["rule_id"], r["enabled"], _condition(r["when"]), r["effect"], r["reason"])
        for r in raws
    ]


class DesignService:
    def __init__(self, store: Store, *, dispatch_draft_guard: Callable | None = None,
                 require_latest_dispatch_draft: bool = False):
        self.store = store
        self.dispatch_draft_guard = dispatch_draft_guard
        self.require_latest_dispatch_draft = require_latest_dispatch_draft

    # -- transaction-internal ops (also reused by records.commit_batch) -----
    def run_op(
        self, command: str, handles: Handles, ctx: CommandContext, payload: Any
    ) -> None:
        """Run one whitelisted command body on an existing UnitOfWork handle.

        Capability and transaction ownership stay with the caller; this method
        only validates the v1 payload schema and applies the business rules.
        """
        impl = _OP_HANDLERS.get(command)
        if impl is None:
            raise KernelError(unsupported_command(f"{command} is not a reusable design op"))
        body = checked_payload(command, payload)
        impl(self, handles, ctx, body)

    def _callback(self, command: str, ctx: CommandContext) -> Callable:
        impl = _OP_HANDLERS[command]

        def callback(h, body):
            impl(self, h, ctx, body)

        return callback

    def _run(self, ctx, command, payload, callback, capability="design.write"):
        require_scope(self.store, ctx.scope, capability)

        def cb(h):
            # Validation happens inside the transaction, exactly as before the
            # op split, so error ordering and rollback semantics stay identical.
            callback(h, checked_payload(command, payload))

        return UnitOfWork(self.store, ctx, command).execute(cb)

    def _expected(self, ctx, object_id, pointer, object_type=None):
        for eh in ctx.expected_heads:
            if (
                eh.object_ref.object_id == object_id
                and eh.pointer_name == pointer
                and (object_type is None or eh.object_ref.object_type == object_type)
            ):
                return eh.expected_head_version
        return None

    def _publish(self, h, ref, pointer="current"):
        head = self.store.get_head(ref.object_type, ref.object_id, pointer)
        h.records.publish_head(
            ref, pointer, expected_head_version=str(head["head_version"]) if head else None
        )

    # -- public command surface --------------------------------------------
    def create_task(self, ctx, payload):
        return self._run(ctx, "task.create", payload, self._callback("task.create", ctx))

    def requirement_save(self, ctx, payload):
        return self._run(ctx, "requirement.save", payload, self._callback("requirement.save", ctx))

    def requirement_confirm(self, ctx, payload):
        return self._run(
            ctx, "requirement.confirm", payload, self._callback("requirement.confirm", ctx)
        )

    def design_save(self, ctx, payload):
        return self._run(ctx, "design.save", payload, self._callback("design.save", ctx))

    def design_confirm(self, ctx, payload):
        return self._run(ctx, "design.confirm", payload, self._callback("design.confirm", ctx))

    def dispatch_draft(self, ctx, payload):
        return self._run(ctx, "dispatch.draft", payload, self._callback("dispatch.draft", ctx))

    def dispatch_confirm(self, ctx, payload):
        return self._run(
            ctx,
            "dispatch.confirm",
            payload,
            self._callback("dispatch.confirm", ctx),
            "dispatch.confirm",
        )

    def dispatch_revoke(self, ctx, payload):
        return self._run(
            ctx,
            "dispatch.revoke",
            payload,
            self._callback("dispatch.revoke", ctx),
            "dispatch.confirm",
        )

    def rules_save(self, ctx, payload):
        return self._run(
            ctx, "rules.save", payload, self._callback("rules.save", ctx), "rules.publish"
        )

    def rules_preview(self, ctx, payload):
        return self._run(
            ctx, "rules.preview", payload, self._callback("rules.preview", ctx), "rules.publish"
        )

    def rules_publish(self, ctx, payload):
        return self._run(
            ctx, "rules.publish", payload, self._callback("rules.publish", ctx), "rules.publish"
        )

    def publish_technical_rules(self, ctx, payload):
        """Publish launcher rules only while the Store has no current approvals."""
        def publish(h, body):
            if self.store.current_head_ids("approval"):
                raise KernelError(stale_revision("technical rules publication requires no existing approvals"))
            _op_rules_publish(self, h, ctx, body)

        return self._run(ctx, "rules.publish", payload, publish, "rules.publish")

    #: Host-owned reference data a documented flow needs before confirmation:
    #: recipes (acceptance items), budgets, network policies, execution roots
    #: and design decisions used to be reachable only by writing the Store
    #: directly. ``resources.save`` (v1.1) gives normal callers the same entry
    #: with explicit kinds; downstream commands keep validating every reference.
    RESOURCE_KINDS = frozenset(
        {"recipe", "budget", "network_policy", "execution_root", "design_decision"}
    )

    def resource_save(self, ctx, payload):
        require_scope(self.store, ctx.scope, "design.write")
        if not isinstance(payload, dict):
            raise KernelError(invalid_input("resources.save payload must be an object"))
        kind = payload.get("kind")
        body = payload.get("payload")

        def cb(h):
            if kind not in self.RESOURCE_KINDS:
                raise KernelError(
                    invalid_input(f"resource kind {kind!r} is not declarable via resources.save")
                )
            if not isinstance(body, dict):
                raise KernelError(invalid_input("resources.save payload must be an object"))
            oid = payload.get("object_id") or _new_id(kind)
            if kind == "execution_root":
                if "task_ref" not in body:
                    raise KernelError(invalid_input("execution_root requires task_ref"))
                task, _ = exact(self.store, body["task_ref"], "task")
                task_version = self._expected(ctx, task.object_id, "current", "task")
                if task_version is not None:
                    task_head = self.store.get_head("task", task.object_id, "current")
                    if (task_head is None or task_head["revision_id"] != task.revision_id
                            or str(task_head["head_version"]) != task_version):
                        raise KernelError(stale_revision("execution root task is no longer current"))
            head = self.store.get_head(kind, oid, "current")
            expected = self._expected(ctx, oid, "current", kind)
            if expected is None and head:
                expected = str(head["head_version"])
            r = h.records.append_revision(kind, oid, body, kind + ".v1")
            h.records.publish_head(r, "current", expected)
            h.outcome.object_refs = (r,)
            h.audit("resources.saved", {"kind": kind, "object_id": oid})

        return UnitOfWork(self.store, ctx, "resources.save").execute(cb)


# -- per-command ops (self, handles, CommandContext, validated body) ---------


def _op_task_create(service, h, ctx, body):
    validate_refs(service.store, body)
    if body["mode"] != ctx.scope.mode:
        raise KernelError(permission_denied("task mode differs from trusted scope"))
    oid = _new_id("task")
    r = h.records.append_revision("task", oid, {**body, "task_id": oid, "phase": "draft"}, "task.v1")
    h.records.publish_head(r, "current")
    h.outcome.object_refs = (r,)


def _op_requirement_save(service, h, ctx, body):
    validate_refs(service.store, body)
    oid = body.pop("object_id", None) or _new_id("requirement")
    parent = ObjectRef.from_dict(body.pop("parent_ref")) if "parent_ref" in body else None
    if parent and (parent.object_type != "requirement" or parent.object_id != oid):
        raise KernelError(invalid_input("parent is not this requirement"))
    r = h.records.append_revision("requirement", oid, body, "requirement.v1", parent_ref=parent)
    h.records.publish_head(r, "draft", service._expected(ctx, oid, "draft", "requirement"))
    h.outcome.object_refs = (r,)


def _op_requirement_confirm(service, h, ctx, body):
    ref, draft = current(service.store, body["draft_ref"], "requirement", "draft")
    items = body["acceptance_items"]
    if not any(i["required"] for i in items):
        raise KernelError(required_fact_unknown("zero required acceptance items"))
    if len({i["item_id"] for i in items}) != len(items):
        raise KernelError(invalid_input("duplicate acceptance item IDs"))
    for item in items:
        if item["requirement_ref"] != ref.to_dict():
            raise KernelError(invalid_input("acceptance must bind the exact requirement draft"))
        exact(service.store, item["recipe_ref"], "recipe")
    acceptance = h.records.append_revision(
        "acceptance",
        ref.object_id,
        {"requirement_ref": ref.to_dict(), "acceptance_items": items},
        "acceptance.v1",
    )
    service._publish(h, acceptance)
    confirmed = h.records.append_revision(
        "requirement",
        ref.object_id,
        {
            **draft["payload"],
            "confirmed_assumptions": body["confirmed_assumptions"],
            "acceptance_items": items,
            "acceptance_refs": [acceptance.to_dict()],
            "confirmed_from_ref": ref.to_dict(),
        },
        "requirement.v1",
        parent_ref=ref,
    )
    h.records.publish_head(
        confirmed, "current", service._expected(ctx, ref.object_id, "current", "requirement")
    )
    h.outcome.object_refs = (confirmed, acceptance)


def _op_design_save(service, h, ctx, body):
    validate_refs(service.store, body)
    oid = body.pop("object_id", None) or _new_id("design")
    parent = ObjectRef.from_dict(body.pop("parent_ref")) if "parent_ref" in body else None
    options = [x["strategy_id"] for x in body["options"]]
    if len(set(options)) != len(options) or body.get("selected_strategy_id", options[0]) not in (
        options
    ):
        raise KernelError(invalid_input("invalid or duplicate selected strategy"))
    r = h.records.append_revision("design", oid, body, "design.v1", parent_ref=parent)
    h.records.publish_head(r, "draft", service._expected(ctx, oid, "draft", "design"))
    h.outcome.object_refs = (r,)


def _op_design_confirm(service, h, ctx, body):
    ref, _ = current(service.store, body["draft_ref"], "design", "draft")
    exact(service.store, body["decision_ref"])
    h.records.publish_head(ref, "current", service._expected(ctx, ref.object_id, "current", "design"))
    h.audit(
        "design.confirmed",
        {"design_ref": ref.to_dict(), "decision_ref": body["decision_ref"]},
    )
    h.outcome.object_refs = (ref,)


def _op_dispatch_draft(service, h, ctx, body):
    validate_refs(service.store, body)
    validate_packet_outputs(service.store, body)
    exact(service.store, body["task_ref"], "task")
    current(service.store, body["design_ref"], "design")
    for ref in body["requirement_refs"]:
        current(service.store, ref, "requirement")
    for ref in body["acceptance_refs"]:
        current(service.store, ref, "acceptance")
    for ref in body["rule_refs"]:
        current(service.store, ref, "rules")
    if body["mode"] != ctx.scope.mode:
        raise KernelError(permission_denied("packet mode differs from trusted scope"))
    ids = [s["strategy_id"] for s in body["strategies"]]
    if len(ids) != len(set(ids)):
        raise KernelError(invalid_input("duplicate strategies"))
    declared = {sha256_digest(r) for r in body["acceptance_refs"]}
    for strategy in body["strategies"]:
        if not {sha256_digest(r) for r in strategy["acceptance_refs"]} <= declared:
            raise KernelError(invalid_input("strategy acceptance is outside packet baseline"))
    if service.dispatch_draft_guard is not None:
        service.dispatch_draft_guard(body)
    r = h.records.append_revision("execution_packet", _new_id("packet"), body, "execution_packet.v1")
    h.records.publish_head(r, "draft")
    # Wire the declared designing transition: drafting a packet moves the task
    # out of draft (designing until dispatch.confirm / dispatch.revoke). The
    # mid-task re-plan path (executing) stays executing by the same table.
    store = service.store
    task_ref = ObjectRef.from_dict(body["task_ref"])
    task_head = store.get_head("task", task_ref.object_id, "current")
    if task_head is None:
        raise KernelError(required_fact_unknown("task has no current revision"))
    current_task = ObjectRef(store.project_id, "task", task_ref.object_id, task_head["revision_id"])
    task = exact(store, current_task)[1]["payload"]
    transition = flow.task_transition(task["phase"], "dispatch.draft")
    if isinstance(transition, flow.Rejection):
        raise KernelError(transition.error)
    if transition.changed:
        task_new = h.records.append_revision(
            "task",
            task_ref.object_id,
            {**task, "phase": transition.to_state},
            "task.v1",
            parent_ref=current_task,
        )
        service._publish(h, task_new)
    h.outcome.object_refs = (r,)


def _unsettled_attempt_hints(attempts, packet_ref):
    """A1: classify the non-terminal attempts bound to a packet by their exit.

    D1 added ``attempt.settle_unobserved`` as the managed convergence exit for
    unobservable attempts, but the old blanket error ("active attempts must be
    cancelled and settled first") never pointed at it, so an ``unknown``
    attempt still looked permanently blocking at revoke/re-confirm time. The
    hint names the real exit per class: active attempts need cancel+settle,
    handle-less unknowns are settleable via attempt.settle_unobserved, and
    unknowns that still carry a durable handle are observable instead
    (attempt.reconcile / attempt.cancel).
    """
    if packet_ref is None:
        return [], [], []
    active, settleable, observable = [], [], []
    for item in attempts:
        payload = item["payload"]
        if payload.get("packet_ref") != packet_ref or flow.attempt_is_terminal(
            payload.get("status", "unknown")
        ):
            continue
        object_id = item["object_id"]
        if payload.get("status", "unknown") == "unknown":
            (observable if payload.get("execution_handle_id") else settleable).append(object_id)
        else:
            active.append(object_id)
    return active, settleable, observable


def _unsettled_attempts_error(active, settleable, observable):
    parts = []
    if active:
        parts.append(
            "active attempts must be cancelled and settled first: " + ",".join(sorted(active))
        )
    if settleable:
        parts.append(
            "unobservable attempts stay blocking until settled via attempt.settle_unobserved "
            "(trusted settlement principal + explicit reason): " + ",".join(sorted(settleable))
        )
    if observable:
        parts.append(
            "unknown attempts with a durable handle must be observed or cancelled first: "
            + ",".join(sorted(observable))
        )
    return KernelError(required_fact_unknown("; ".join(parts)))


def _op_dispatch_confirm(service, h, ctx, data):
    store = service.store
    ref, draft = current(store, data["draft_ref"], "execution_packet", "draft")
    body = draft["payload"]
    validate_refs(store, body)
    validate_packet_outputs(store, body)
    if sha256_digest(body) != data["expected_baseline_digest"]:
        raise KernelError(snapshot_changed())
    if service.require_latest_dispatch_draft:
        task_id = body["task_ref"]["object_id"]
        require_latest_dispatch_draft(store, ref, task_id)
        for expected in ctx.expected_heads:
            guard = expected.object_ref
            if (guard.object_type, guard.object_id, expected.pointer_name) not in {
                ("execution_packet", ref.object_id, "draft"),
                ("task", task_id, "current"),
            }:
                continue
            head = store.get_head(guard.object_type, guard.object_id, expected.pointer_name)
            if (head is None or head["revision_id"] != guard.revision_id
                    or str(head["head_version"]) != expected.expected_head_version):
                raise KernelError(stale_revision("dispatch confirmation basis changed"))
    if service.dispatch_draft_guard is not None:
        service.dispatch_draft_guard(body)
    for raw in (
        body["requirement_refs"]
        + body["acceptance_refs"]
        + body["rule_refs"]
        + [body["design_ref"]]
    ):
        current(store, raw)
    task_ref = ObjectRef.from_dict(body["task_ref"])
    require_work_dispatch_basis(store, task_ref.object_id, body)
    task_head = store.get_head("task", task_ref.object_id, "current")
    if task_head is None:
        raise KernelError(required_fact_unknown("task has no current revision"))
    current_task = ObjectRef(store.project_id, "task", task_ref.object_id, task_head["revision_id"])
    task = exact(store, current_task)[1]["payload"]
    if task["phase"] == TaskPhase.EXECUTING.value:
        # Mid-task re-plan: a confirmed packet may replace the task's
        # packet_ref only between attempts. Old packets, attempts and
        # evidence stay immutable; re-planning is not a retcon.
        packet_ref = task.get("packet_ref")
        active, settleable, observable = _unsettled_attempt_hints(
            QueryService(store).latest_revisions("attempt"), packet_ref
        )
        if active or settleable or observable:
            raise _unsettled_attempts_error(active, settleable, observable)
    env = ready_environment(store, body)
    facts = {
        "task": task,
        "packet": body,
        "scope": body["scope"],
        "environment": env,
        "mode": ctx.scope.mode,
    }
    rules = []
    for raw in body["rule_refs"]:
        rules.extend(_rules(exact(store, raw)[1]["payload"].get("data_rules", [])))
    result = evaluate_rules(rules, facts)
    if not result.passed:
        raise KernelError(
            required_fact_unknown("rules block dispatch: " + ",".join(result.decisions))
        )
    transition = flow.task_transition(task["phase"], "dispatch.confirm")
    if isinstance(transition, flow.Rejection):
        raise KernelError(transition.error)
    h.records.publish_head(
        ref, "current", service._expected(ctx, ref.object_id, "current", "execution_packet")
    )
    task_new = h.records.append_revision(
        "task",
        task_ref.object_id,
        {**task, "phase": transition.to_state, "packet_ref": ref.to_dict()},
        "task.v1",
        parent_ref=current_task,
    )
    service._publish(h, task_new)
    h.outcome.object_refs = (ref,)


def _op_dispatch_revoke(service, h, ctx, body):
    store = service.store
    ref, packet = current(store, body["packet_ref"], "execution_packet")
    task_id = packet["payload"]["task_ref"]["object_id"]
    head = store.get_head("task", task_id, "current")
    if head is None:
        raise KernelError(required_fact_unknown("dispatch packet has no current task"))
    current_task = ObjectRef(store.project_id, "task", task_id, head["revision_id"])
    task = exact(store, current_task)[1]["payload"]
    if task.get("packet_ref") != ref.to_dict():
        raise KernelError(stale_revision("dispatch packet is no longer selected by the task"))
    active, settleable, observable = _unsettled_attempt_hints(
        QueryService(store).latest_revisions("attempt"), ref.to_dict()
    )
    if active or settleable or observable:
        raise _unsettled_attempts_error(active, settleable, observable)
    revoked = h.records.append_revision(
        "execution_packet",
        ref.object_id,
        {**packet["payload"], "revoked": True, "revoke_reason": body["reason"]},
        "execution_packet.v1",
        parent_ref=ref,
    )
    service._publish(h, revoked)
    transition = flow.task_transition(task["phase"], "dispatch.revoke")
    if isinstance(transition, flow.Rejection):
        raise KernelError(transition.error)
    updated_task = {**task, "phase": transition.to_state}
    del updated_task["packet_ref"]
    new = h.records.append_revision("task", task_id, updated_task, "task.v1", parent_ref=current_task)
    service._publish(h, new)
    h.outcome.object_refs = (revoked,)


def _op_rules_save(service, h, ctx, body):
    validate_refs(service.store, body)
    _rules(body["data_rules"])
    ids = [r["rule_id"] for r in body["data_rules"]]
    if len(ids) != len(set(ids)):
        raise KernelError(invalid_input("duplicate rule IDs"))
    oid = body.pop("ruleset_id", None) or _new_id("rules")
    r = h.records.append_revision("rules", oid, body, "rules.v1")
    h.records.publish_head(r, "draft", service._expected(ctx, oid, "draft", "rules"))
    h.outcome.object_refs = (r,)


def _op_rules_preview(service, h, ctx, body):
    store = service.store
    ref, rev = exact(store, body["draft_ref"], "rules")
    seq = int(body["source_as_of"])
    if seq > store.next_commit_seq() - 1:
        raise KernelError(required_fact_unknown("preview watermark is in the future"))
    rules = _rules(rev["payload"]["data_rules"])
    impacts = []
    for item in QueryService(store).latest_revisions("task", as_of_seq=seq):
        result = evaluate_rules(rules, {"task": item["payload"], "mode": ctx.scope.mode})
        impacts.append(
            {
                "task_id": item["object_id"],
                "blocked": result.blocked,
                "require_human": result.require_human,
                "decisions": list(result.decisions),
            }
        )
    r = h.records.append_revision(
        "rule_impact_preview",
        _new_id("preview"),
        {
            "draft_ref": ref.to_dict(),
            "draft_digest": rev["digest"],
            "source_as_of": str(seq),
            "impacts": impacts,
        },
        "rule_impact_preview.v1",
    )
    h.outcome.object_refs = (r,)


def _op_rules_publish(service, h, ctx, body):
    store = service.store
    ref, rev = current(store, body["draft_ref"], "rules", "draft")
    _, preview = exact(store, body["impact_preview_ref"], "rule_impact_preview")
    if (
        preview["payload"].get("draft_ref") != ref.to_dict()
        or preview["payload"].get("draft_digest") != rev["digest"]
    ):
        raise KernelError(stale_revision("impact preview belongs to another draft"))
    h.records.publish_head(
        ref, "current", service._expected(ctx, ref.object_id, "current", "rules")
    )
    h.audit(
        "rules.published",
        {
            "rules_ref": ref.to_dict(),
            "preview_ref": body["impact_preview_ref"],
            "effective_seq": str(h.records.commit_seq),
            "existing_packets_unchanged": True,
        },
    )
    h.outcome.object_refs = (ref,)


#: Commands whose bodies are reusable inside records.commit_batch.
_OP_HANDLERS = {
    "task.create": _op_task_create,
    "requirement.save": _op_requirement_save,
    "requirement.confirm": _op_requirement_confirm,
    "design.save": _op_design_save,
    "design.confirm": _op_design_confirm,
    "dispatch.draft": _op_dispatch_draft,
    "dispatch.confirm": _op_dispatch_confirm,
    "dispatch.revoke": _op_dispatch_revoke,
    "rules.save": _op_rules_save,
    "rules.preview": _op_rules_preview,
    "rules.publish": _op_rules_publish,
}

#: The subset records.commit_batch may execute (rules.publish is intentionally
#: excluded: it is a decisive publish and stays a single top-level command).
BATCH_REUSABLE_COMMANDS = frozenset(
    {
        "task.create",
        "requirement.save",
        "requirement.confirm",
        "design.save",
        "design.confirm",
        "rules.save",
        "rules.preview",
        "dispatch.draft",
        "dispatch.confirm",
        "dispatch.revoke",
    }
)
