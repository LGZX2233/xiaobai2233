"""Exact predecessor relationship for a planned retry branch."""

from __future__ import annotations

from pathlib import Path

from ...contracts import ObjectRef
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.store.uow import UnitOfWork
from ...domain.flow import attempt_is_terminal
from ..design.references import current, exact
from ..security import require_scope
from .task_form import BranchTaskFormService

RECORD_RETRY = "record-attempt-retry"
RETRY_TYPE = "execution_flow_retry"
_BRANCH = "execution_flow_dispatch_branch"


def _pinned_current(store, raw, kind):
    if not isinstance(raw, dict) or set(raw) != {"project_id", "object_type", "object_id", "revision_id", "digest"}:
        raise KernelError(invalid_input("retry requires exact references with digests"))
    ref, row = current(store, raw, kind)
    if row["digest"] != raw["digest"]:
        raise KernelError(stale_revision("retry reference digest differs from the saved revision"))
    return ref, row["payload"]


def retry_target(store, mode, task_ref, branch_ref, branch):
    if (branch.get("status") != "planned" or branch.get("send_status") != "not_started"
            or branch.get("cancel_status") != "none" or branch.get("attempt_intent_ref")):
        raise KernelError(stale_revision("retry must be pinned before dispatch starts"))
    if store.get_head(RETRY_TYPE, branch_ref.object_id, "current") is not None:
        raise KernelError(stale_revision("this branch already has a retry predecessor"))
    _, packet = exact(store, branch["design_packet_ref"], "execution_packet")
    form_pin = branch["task_form_ref"]
    form = BranchTaskFormService(store).validated_exact_payload(
        form_pin, require_current=True, allow_task_phase_lineage=True,
    )
    contract = form["execution_contract"]
    if not _same_task(store, task_ref, form["task_ref"]) or packet["payload"].get("mode") != mode:
        raise KernelError(invalid_input("retry must stay on the bound work and mode"))
    root, row = exact(store, contract["execution_root_ref"], "execution_root")
    return branch_ref.object_id, form_pin, contract, root, Path(row["payload"]["path"]).resolve()


def _same_task(store, *refs):
    tasks = [ObjectRef.from_dict(raw) for raw in refs]
    return (all(task.project_id == store.project_id and task.object_type == "task" for task in tasks)
            and len({task.object_id for task in tasks}) == 1)


def retry_predecessor(store, mode, task_ref, previous, *, allow_unknown):
    status = previous.get("status")
    if not (attempt_is_terminal(status) or (allow_unknown and status == "unknown")):
        raise KernelError(invalid_input("retry predecessor must be settled"))
    if previous.get("mode") != mode or not _same_task(store, task_ref, previous["task_ref"]):
        raise KernelError(invalid_input("retry predecessor must belong to the bound work and mode"))
    branch, prior = exact(store, previous.get("dispatch_branch_ref"), _BRANCH)
    if previous.get("dispatch_branch_id") != branch.object_id:
        raise KernelError(invalid_input("retry predecessor lacks the exact dispatch branch"))
    root, root_row = exact(store, previous["execution_root_ref"], "execution_root")
    return branch.object_id, prior["payload"]["task_form_ref"], previous["strategy_id"], root, Path(root_row["payload"]["path"]).resolve()


def retry_pair(target, predecessor):
    branch_id, form, contract, root, path = target
    old_branch_id, old_form, old_strategy, old_root, old_path = predecessor
    return (branch_id != old_branch_id and ObjectRef.from_dict(form).object_id != ObjectRef.from_dict(old_form).object_id
            and contract["strategy_id"] == old_strategy and root.object_id != old_root.object_id
            and not path.is_relative_to(old_path) and not old_path.is_relative_to(path))


def record_retry(store, ctx, payload, *, confirmed_choice=None, command=f"workbench.{RECORD_RETRY}"):
    require_scope(store, ctx.scope, "dispatch.confirm")
    if not isinstance(payload, dict) or set(payload) != {"workBindingRef", "branchRef", "previousAttemptRef", "reason"}:
        raise KernelError(invalid_input("retry requires work binding, new branch, prior attempt and reason"))
    reason = payload["reason"]
    if not isinstance(reason, str) or not reason.strip() or len(reason) > 2400:
        raise KernelError(invalid_input("retry requires a bounded nonempty reason"))

    def write(handles):
        _, work = _pinned_current(store, payload["workBindingRef"], "project_work_formal_binding")
        branch_ref, branch = _pinned_current(store, payload["branchRef"], _BRANCH)
        _, previous = _pinned_current(store, payload["previousAttemptRef"], "attempt")
        choice = confirmed_choice() if confirmed_choice else None
        target = retry_target(store, ctx.scope.mode, work["taskRef"], branch_ref, branch)
        predecessor = retry_predecessor(store, ctx.scope.mode, work["taskRef"], previous,
                                        allow_unknown=choice is None)
        if not retry_pair(target, predecessor):
            raise KernelError(invalid_input("retry requires a distinct frozen branch and isolated root in the same strategy"))
        _, form_pin, contract, _, _ = target
        ref = handles.records.append_revision(
            RETRY_TYPE, branch_ref.object_id,
            {**payload, "reason": reason.strip(), "formRef": form_pin, "executionRootRef": contract["execution_root_ref"],
             **({"human_choice": choice} if choice else {})},
            f"{RETRY_TYPE}.v1",
        )
        handles.records.publish_head(ref, "current", "0")
        handles.outcome.object_refs = (ref,)
        handles.audit(command, {"sessionId": ctx.scope.session_id, **choice} if choice else None,
                      object_refs=[ref.to_dict()])

    return UnitOfWork(store, ctx, command).execute(write)


def retry_identity(store, branch_id, form_ref, root_ref):
    head = store.get_head(RETRY_TYPE, branch_id, "current")
    if head is None:
        return {}
    ref = ObjectRef(store.project_id, RETRY_TYPE, branch_id, head["revision_id"])
    row = store.get_revision(ref)
    retry = row["payload"]
    if retry["formRef"] != form_ref or ObjectRef.from_dict(retry["executionRootRef"]) != root_ref:
        raise KernelError(stale_revision("attempt does not match its frozen retry relationship"))
    return {"retry_of_attempt_ref": retry["previousAttemptRef"],
            "retry_ref": {**ref.to_dict(), "digest": row["digest"]}}
