"""Current, bounded choices for an authenticated work conversation."""

from __future__ import annotations

import json

from ...application.delivery.service import DeliveryService
from ...application.execution_flow.retry import (
    RETRY_TYPE,
    retry_pair,
    retry_predecessor,
    retry_target,
)
from ...application.module_collaboration import _current
from ...application.project_workbench import _exact
from ...application.work_branch_decisions import (
    ADOPT_BRANCH,
    BRANCH_DECISIONS,
    CANDIDATE,
    RETRY_BRANCH,
    VERIFICATION,
    branch_attempt,
    decision_work,
    verify_adoption,
)
from ...contracts import ObjectRef
from ...contracts.errors import KernelError, invalid_input
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope
from .project_directory import _directory_result, _formal_task_binding
from .work_execution_directory import _id, _rows

KIND = "work-branch-decisions"
_MAX_BRANCHES = 50
_MAX_VERIFICATIONS = 8
_MAX_RETRY_CHOICES = 10


def _reports(store, attempt_ref):
    return store.conn.execute(
        """SELECT r.object_id,r.revision_id,r.digest,r.payload_json FROM entity_head h
           JOIN revision r ON (r.project_id,r.type,r.object_id,r.revision_id) =
               (h.project_id,h.type,h.object_id,h.revision_id)
           WHERE h.project_id=? AND h.type='verification' AND h.pointer_name='current'
             AND json_extract(r.payload_json,'$.passed')=1 AND json_extract(r.payload_json,'$.validity')='current'
             AND json_extract(r.payload_json,'$.attempt_ref.project_id')=?
             AND json_extract(r.payload_json,'$.attempt_ref.object_type')='attempt'
             AND json_extract(r.payload_json,'$.attempt_ref.object_id')=?
             AND json_extract(r.payload_json,'$.attempt_ref.revision_id')=?
           ORDER BY h.updated_seq DESC,r.object_id LIMIT ?""",
        (store.project_id, store.project_id, attempt_ref.object_id, attempt_ref.revision_id, _MAX_VERIFICATIONS + 1),
    ).fetchall()


def _adoption_evidence(store, attempt_ref, attempt, gaps):
    if attempt.get("status") != "completed":
        return None, None
    reports = _reports(store, attempt_ref)
    if len(reports) > _MAX_VERIFICATIONS:
        gaps.append({"id": attempt_ref.object_id, "reason": "verification-read-limit"})
        return None, None
    evidence = {}
    for oid, revision, digest, raw in reports:
        report = json.loads(raw)
        source = report.get("candidate_manifest_ref", {})
        if not isinstance(source, dict) or not _id(source.get("object_id")):
            continue
        current = _current(store, CANDIDATE, source["object_id"])
        if current is None:
            continue
        candidate = _exact(*current[:2])
        verification = {**ObjectRef(store.project_id, VERIFICATION, oid, revision).to_dict(), "digest": digest}
        try:
            verify_adoption(store, attempt_ref, attempt, candidate, verification)
        except KernelError:
            continue
        evidence.setdefault(candidate["object_id"], (candidate, verification))
    if len(evidence) > 1:
        gaps.append({"id": attempt_ref.object_id, "reason": "multiple-verified-candidates"})
        return None, None
    return next(iter(evidence.values()), (None, None))


def read_branch_decisions(store, scope, *, work_id, conversation_id, search, cursor, limit, as_of,
                          module_id, direction, client_intent_id, check_ref, item_id):
    if (not _id(work_id) or limit != 50 or search or any(arg is not None for arg in
            (cursor, as_of, module_id, direction, client_intent_id, check_ref, item_id))):
        raise KernelError(invalid_input("branch decisions require a current work and conversation lookup"))
    with QueryService(store)._read_tx():
        seq = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(None)
        work, formal_record, _ = decision_work(store, scope, work_id, conversation_id)
        formal = _formal_task_binding(store, work_id, seq) if formal_record else None
        extra = {"workRef": _exact(*work[:2]), "workId": work_id, "conversationId": conversation_id,
                 "workBindingRef": formal["ref"] if formal else None,
                 "permissions": {"adopt": scope.has(BRANCH_DECISIONS[ADOPT_BRANCH]),
                                 "retry": scope.has(BRANCH_DECISIONS[RETRY_BRANCH])}}
        if formal is None:
            return _directory_result(store, KIND, seq, items=[], next_cursor=None,
                                     coverage={"state": "complete", "reason": "no-formal-binding"}, **extra)
        task = ObjectRef.from_dict(formal["taskRef"])
        allow = work[1]["payload"].get("disposition") == "open" and formal["phase"] != "closed"
        items, gaps = _choices(store, scope, seq, formal, task, conversation_id, allow)
    state = "partial" if any(gap["reason"].endswith("read-limit") for gap in gaps) else "unknown" if gaps else "complete"
    return _directory_result(store, KIND, seq, items=items, next_cursor=None, coverage={"state": state, "gaps": gaps}, **extra)


def _choices(store, scope, seq, formal, task, conversation_id, allow):
    rows = _rows(store, "work-branches", task, formal, scope.mode, None, seq, "", _MAX_BRANCHES)
    gaps = [{"reason": "branch-read-limit"}] if len(rows) > _MAX_BRANCHES else []
    selection = DeliveryService(store)._current_selections_for(task.object_id, "delivery")
    if len(selection) > 1:
        gaps.append({"reason": "multiple-current-selections"})
    chosen_ref, chosen_body = None, None
    if len(selection) == 1:
        chosen_ref = _exact(selection[0][0], store.get_revision(selection[0][0]))
        chosen_body = selection[0][1]
    targets, retries, predecessors, items = {}, [], {}, []
    for _, kind, oid, revision, digest, raw in rows[:_MAX_BRANCHES]:
        ref = ObjectRef(store.project_id, kind, oid, revision)
        pin = {**ref.to_dict(), "digest": digest}
        branch = json.loads(raw)
        item = {"id": oid, "ref": pin, "attemptRef": None, "candidateRef": None, "selected": None,
                "adoption": None, "retry": {"eligible": False, "choices": [], "recorded": []}}
        items.append(item)
        retry = _current(store, RETRY_TYPE, oid)
        if retry:
            retries.append((oid, retry))
        if (allow and scope.has(BRANCH_DECISIONS[RETRY_BRANCH]) and branch.get("status") == "planned" and not retry
                and branch.get("send_status") == "not_started" and branch.get("cancel_status") == "none"
                and not branch.get("attempt_intent_ref")):
            try:
                targets[oid] = retry_target(store, scope.mode, formal["taskRef"], ref, branch)
            except (KernelError, OSError):
                gaps.append({"id": oid, "reason": "retry-target-needs-current-frozen-basis"})
        try:
            attempt = branch_attempt(store, scope.mode, formal["taskRef"], ref, branch)
        except KernelError:
            gaps.append({"id": oid, "reason": "branch-attempt-unavailable"})
            continue
        if attempt is None:
            continue
        attempt_ref, body = attempt[0], attempt[1]["payload"]
        item["attemptRef"] = _exact(*attempt[:2])
        if chosen_body is not None and chosen_body["attempt_ref"] == attempt_ref.to_dict():
            item["selected"] = chosen_ref
        if allow and scope.has(BRANCH_DECISIONS[ADOPT_BRANCH]):
            candidate, report = _adoption_evidence(store, attempt_ref, body, gaps)
            item["candidateRef"] = candidate
            if report is not None and len(selection) <= 1 and item["selected"] is None:
                item["adoption"] = {"input": {"workBindingRef": formal["ref"], "branchRef": pin,
                                               "attemptRef": item["attemptRef"], "candidateRef": candidate,
                                               "verificationRef": report, "expectedSelectionRef": chosen_ref,
                                               "conversationId": conversation_id}}
        predecessor = None
        if allow and scope.has(BRANCH_DECISIONS[RETRY_BRANCH]):
            try:
                predecessor = retry_predecessor(store, scope.mode, formal["taskRef"], body, allow_unknown=False)
            except (KernelError, OSError):
                pass
        predecessors[attempt_ref.object_id] = (item, predecessor)
        item["retry"]["eligible"] = predecessor is not None
    for branch_id, retry in retries:
        body = retry[1]["payload"]
        previous = body.get("previousAttemptRef", {})
        if body.get("workBindingRef") == formal["ref"] and previous.get("object_id") in predecessors:
            item, _ = predecessors[previous["object_id"]]
            item["retry"]["recorded"].append({"branchId": branch_id, "ref": _exact(*retry[:2])})
    pins = {item["id"]: item["ref"] for item in items}
    for item, predecessor in predecessors.values():
        if predecessor is None or item["retry"]["recorded"]:
            continue
        choices = [branch_id for branch_id, target in targets.items() if retry_pair(target, predecessor)]
        if len(choices) > _MAX_RETRY_CHOICES:
            gaps.append({"id": item["id"], "reason": "retry-target-read-limit"})
        item["retry"]["choices"] = [
            {"branchId": branch_id, "label": targets[branch_id][2]["strategy_id"],
             "input": {"workBindingRef": formal["ref"], "branchRef": pins[branch_id],
                       "previousAttemptRef": item["attemptRef"], "conversationId": conversation_id}}
            for branch_id in choices[:_MAX_RETRY_CHOICES]
        ]
    return items, gaps
