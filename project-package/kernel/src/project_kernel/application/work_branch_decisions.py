"""Authorize explicit decisions on an exact branch within a bound work conversation."""

from __future__ import annotations

from ..contracts import ObjectRef, sha256_digest
from ..contracts.dto import CommandContext, ExpectedHead
from ..contracts.errors import (
    KernelError,
    invalid_input,
    permission_denied,
    reference_not_found,
    scope_mismatch,
    stale_revision,
)
from ..domain.flow import acceptance_basis, attempt_is_terminal
from .delivery.service import CAP_VERIFICATION, DeliveryService
from .design.references import exact
from .execution_flow.dispatch import DISPATCH_OBJECT_TYPES
from .execution_flow.retry import RETRY_TYPE, _pinned_current, record_retry
from .module_collaboration import _current, active_term
from .project_workbench import (
    _SESSION,
    CAPABILITY,
    FORMAL_BINDING,
    NATIVE_BINDING,
    WORK,
    _exact,
    _fields,
    _text,
)
from .security import require_scope

ADOPT_BRANCH = "adopt-work-branch"
RETRY_BRANCH = "retry-work-branch"
BRANCH_DECISIONS = {ADOPT_BRANCH: CAP_VERIFICATION, RETRY_BRANCH: "dispatch.confirm"}
BRANCH = DISPATCH_OBJECT_TYPES["branch"]
CANDIDATE = "candidate_manifest"
VERIFICATION = "verification"
_BINDING_FIELDS = ("workBindingRef", "branchRef", "conversationId", "reason")


def configured_decision_capabilities(config):
    # Workbench grants stay out of the model-facing collaboration capabilities.
    return ({"dispatch.confirm"} & set(config.get("capabilities", ()))) | (
        {CAP_VERIFICATION} & set(config.get("workbench_capabilities", ()))
    )


def _record_pin(store, raw, kind):
    ref, row = exact(store, raw, kind)
    if isinstance(raw, dict) and "digest" in raw and raw["digest"] != row["digest"]:
        raise KernelError(stale_revision("saved branch relation has a different digest"))
    return ref, row


def decision_work(store, scope, work_id, conversation_id, *, writing=False):
    require_scope(store, scope, "project.read")
    if not scope.session_id or not isinstance(conversation_id, str) or not _SESSION.fullmatch(conversation_id):
        raise KernelError(invalid_input("a concrete conversation is required"))
    if not scope.has("project.admin") and scope.session_id != conversation_id:
        raise KernelError(permission_denied("this session cannot decide for another conversation"))
    bound = _current(store, NATIVE_BINDING, conversation_id)
    work = _current(store, WORK, work_id)
    if not bound or not work:
        raise KernelError(reference_not_found("work conversation is unavailable"))
    binding = bound[1]["payload"]
    if binding.get("workId") != work_id or binding.get("sessionId") != conversation_id:
        raise KernelError(reference_not_found("work conversation is unavailable"))
    pinned_work, _ = _record_pin(store, binding.get("workRef"), WORK)
    if pinned_work.object_id != work_id:
        raise KernelError(scope_mismatch("conversation binding belongs to a different work"))
    module_id = work[1]["payload"].get("moduleId")
    if not scope.has("project.admin"):
        if not module_id:
            raise KernelError(permission_denied("authorization for this module work is required"))
        active_term(store, scope, module_id)
    formal = _current(store, FORMAL_BINDING, work_id)
    if writing and (not formal or work[1]["payload"].get("disposition") != "open"):
        raise KernelError(stale_revision("the work no longer has an open formal task"))
    return work, formal, _exact(*bound[:2])


def native_decision_work_id(store, scope):
    if not scope.session_id:
        return None
    native = _current(store, NATIVE_BINDING, scope.session_id)
    if native is None:
        return None
    work_id = native[1]["payload"].get("workId")
    try:
        decision_work(store, scope, work_id, scope.session_id)
    except KernelError:
        return None
    return work_id


def branch_attempt(store, mode, task_pin, branch_ref, branch):
    intent = branch.get("attempt_intent_ref")
    if not intent:
        return None
    intent_ref, intent_row = _record_pin(store, intent, "attempt")
    attempt = _current(store, "attempt", intent_ref.object_id)
    if not attempt:
        raise KernelError(reference_not_found("branch attempt is unavailable"))
    body = attempt[1]["payload"]
    task, _ = _record_pin(store, body.get("task_ref"), "task")
    source_branch, source_row = _record_pin(store, body.get("dispatch_branch_ref"), BRANCH)
    packet, _ = _record_pin(store, body.get("packet_ref"), "execution_packet")
    branch_packet, _ = _record_pin(store, branch.get("design_packet_ref"), "execution_packet")
    if (task.object_id != task_pin["object_id"] or body.get("mode") != mode
            or body.get("dispatch_branch_id") != branch_ref.object_id or source_branch.object_id != branch_ref.object_id
            or body.get("dispatch_batch_id") != branch.get("batch_id") or packet != branch_packet
            or source_row["payload"].get("design_packet_ref") != branch.get("design_packet_ref")
            or intent_row["payload"].get("dispatch_branch_ref") != body.get("dispatch_branch_ref")):
        raise KernelError(scope_mismatch("attempt belongs to another branch, mode or work"))
    return attempt


def verify_adoption(store, attempt_ref, attempt, candidate_raw, report_raw):
    candidate_ref, candidate = _pinned_current(store, candidate_raw, CANDIDATE)
    report_ref, report = _pinned_current(store, report_raw, VERIFICATION)
    source_attempt, _ = _record_pin(store, candidate.get("attempt_ref"), "attempt")
    report_attempt, _ = _record_pin(store, report.get("attempt_ref"), "attempt")
    report_candidate, _ = _record_pin(store, report.get("candidate_manifest_ref"), CANDIDATE)
    if (attempt.get("status") != "completed" or source_attempt != attempt_ref or report_attempt != attempt_ref
            or report_candidate != candidate_ref or report.get("passed") is not True or report.get("validity") != "current"
            or report.get("evidence_mode") != attempt.get("mode")
            or report.get("candidate_digest") != (candidate.get("candidate_digest") or candidate.get("digest"))):
        raise KernelError(stale_revision("candidate lacks a passing current verification on this branch attempt"))
    packet_ref, packet_row = _record_pin(store, attempt.get("packet_ref"), "execution_packet")
    packet = packet_row["payload"]
    packet_head = store.get_head("execution_packet", packet_ref.object_id, "current")
    if (not packet_head or packet_head["revision_id"] != packet_ref.revision_id
            or packet.get("mode") != attempt.get("mode") or packet.get("revoked")):
        raise KernelError(stale_revision("verification's execution packet is no longer current"))
    acceptance = report.get("acceptance_refs", ())
    packet_acceptance = packet.get("acceptance_refs")
    if packet_acceptance is not None and {ObjectRef.from_dict(raw) for raw in acceptance} != {
        ObjectRef.from_dict(raw) for raw in packet_acceptance
    }:
        raise KernelError(stale_revision("verification did not use the packet's acceptance references"))
    if acceptance:
        items = DeliveryService(store)._resolve_items([], acceptance, current=True)
        if not items or acceptance_basis(items) != report.get("acceptance_basis"):
            raise KernelError(stale_revision("verification acceptance basis changed"))
    return report_ref


def _selection_guard(store, delivery, task_id, expected):
    prior = delivery._current_selections_for(task_id, "delivery")
    if expected is None and not prior:
        return ()
    if len(prior) != 1 or expected is None:
        raise KernelError(stale_revision("current selection changed after the review"))
    ref, _, head = prior[0]
    current, _ = _pinned_current(store, expected, "selection")
    if current != ref:
        raise KernelError(stale_revision("expected selection belongs to another work"))
    return (ExpectedHead(ref, "current", str(head["head_version"])),)


def require_branch_action(store, scope, action, data):
    require_scope(store, scope, CAPABILITY)
    require_scope(store, scope, BRANCH_DECISIONS[action])
    required = ("attemptRef", "candidateRef", "verificationRef", "expectedSelectionRef") if action == ADOPT_BRANCH else ("previousAttemptRef",)
    _fields(data, (*_BINDING_FIELDS, *required))
    work_pin = data["workBindingRef"]
    if not isinstance(work_pin, dict) or not isinstance(work_pin.get("object_id"), str):
        raise KernelError(invalid_input("an exact formal work binding is required"))
    work, formal, conversation_pin = decision_work(store, scope, work_pin["object_id"], data["conversationId"], writing=True)
    if work_pin != _exact(*formal[:2]):
        raise KernelError(stale_revision("formal binding changed after the review"))
    task, _ = _record_pin(store, formal[1]["payload"]["taskRef"], "task")
    current_task = _current(store, "task", task.object_id)
    if not current_task or current_task[1]["payload"].get("phase") == "closed":
        raise KernelError(stale_revision("the formal task is closed"))
    _text(data["reason"], 2400)
    return work, formal, conversation_pin


def decide_work_branch(store, scope, action, key, data):
    command = f"workbench.{action}"
    ctx = CommandContext(scope, key, key, sha256_digest({"action": action, "input": data, "sessionId": scope.session_id}))

    def actor_context():
        work, formal, conversation_pin = require_branch_action(store, scope, action, data)
        return formal[1]["payload"]["taskRef"], {
            "work_ref": _exact(*work[:2]), "work_binding_ref": data["workBindingRef"],
            "conversation_ref": conversation_pin, "conversation_id": data["conversationId"],
            "actor_session_id": scope.session_id, "decided_by": scope.principal_id, "actor_kind": "human",
        }

    if action == RETRY_BRANCH:
        def confirm_retry():
            task_pin, actor = actor_context()
            previous_ref, previous = _pinned_current(store, data["previousAttemptRef"], "attempt")
            if not attempt_is_terminal(previous.get("status")):
                raise KernelError(stale_revision("the predecessor's outcome has not settled"))
            branch_ref, _ = _record_pin(store, previous.get("dispatch_branch_ref"), BRANCH)
            source = _current(store, BRANCH, branch_ref.object_id)
            attached = branch_attempt(store, scope.mode, task_pin, source[0], source[1]["payload"]) if source else None
            if not attached or attached[0] != previous_ref:
                raise KernelError(scope_mismatch("predecessor is outside this work's branch"))
            if store.conn.execute(
                """SELECT 1 FROM entity_head h JOIN revision r ON
                       (r.project_id,r.type,r.object_id,r.revision_id)=(h.project_id,h.type,h.object_id,h.revision_id)
                   WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'
                     AND json_extract(r.payload_json,'$.workBindingRef.object_id')=?
                     AND json_extract(r.payload_json,'$.previousAttemptRef.object_id')=? LIMIT 1""",
                (store.project_id, RETRY_TYPE, data["workBindingRef"]["object_id"], previous_ref.object_id),
            ).fetchone():
                raise KernelError(stale_revision("this attempt already has a recorded retry"))
            return {**actor, "previous_branch_ref": _exact(*source[:2])}

        payload = {field: data[field] for field in ("workBindingRef", "branchRef", "previousAttemptRef", "reason")}
        return record_retry(store, ctx, payload, confirmed_choice=confirm_retry, command=command)

    delivery = DeliveryService(store)

    def confirm_adoption():
        task_pin, actor = actor_context()
        branch_ref, branch = _pinned_current(store, data["branchRef"], BRANCH)
        attempt_ref, attempt = _pinned_current(store, data["attemptRef"], "attempt")
        attached = branch_attempt(store, scope.mode, task_pin, branch_ref, branch)
        if not attached or attached[0] != attempt_ref:
            raise KernelError(scope_mismatch("candidate attempt is outside this work's branch"))
        report = verify_adoption(store, attempt_ref, attempt, data["candidateRef"], data["verificationRef"])
        guards = _selection_guard(store, delivery, task_pin["object_id"], data["expectedSelectionRef"])
        if data["expectedSelectionRef"] is not None:
            selected = store.get_revision(ObjectRef.from_dict(data["expectedSelectionRef"]))["payload"]
            if selected.get("human_choice", {}).get("candidate_ref") == data["candidateRef"]:
                raise KernelError(stale_revision("this candidate has already been selected"))
        return {"expected_heads": guards, "verification_ref": report, "record": {
            **actor, "branch_ref": data["branchRef"], "attempt_ref": data["attemptRef"],
            "candidate_ref": data["candidateRef"], "verification_ref": data["verificationRef"],
        }}

    return delivery.select_attempt(ctx, data["attemptRef"], [data["attemptRef"]], "delivery", data["reason"].strip(),
                                   confirmed_choice=confirm_adoption, command=command)


def branch_decision_receipt(store, scope, receipt):
    action = receipt["command"].removeprefix("workbench.")
    if action not in BRANCH_DECISIONS or receipt["status"] != "committed" or len(receipt["object_refs"]) != 1:
        return None
    ref = ObjectRef.from_dict(receipt["object_refs"][0])
    if ref.project_id != store.project_id or ref.object_type != ("selection" if action == ADOPT_BRANCH else RETRY_TYPE):
        return None
    row = store.get_revision(ref)
    if row is None or str(row["commit_seq"]) != receipt["commit_seq"] or row["principal_id"] != scope.principal_id:
        return None
    payload = row["payload"]
    choice = payload.get("human_choice", {})
    if choice.get("actor_kind") != "human" or choice.get("actor_session_id") != scope.session_id:
        return None
    work_binding = choice["work_binding_ref"]
    branch = choice["branch_ref"] if action == ADOPT_BRANCH else payload["branchRef"]
    attempt = choice["attempt_ref"] if action == ADOPT_BRANCH else payload["previousAttemptRef"]
    previous_branch = choice.get("previous_branch_ref")
    return {"ref": _exact(ref, row), "workId": work_binding["object_id"], "conversationId": choice["conversation_id"],
            "workBindingRef": work_binding, "branchId": branch["object_id"], "attemptId": attempt["object_id"],
            "previousBranchId": previous_branch["object_id"] if previous_branch else None,
            "candidateRef": choice.get("candidate_ref")}
