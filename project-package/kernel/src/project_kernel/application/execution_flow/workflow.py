"""Bounded, read-only task workflow projection over persisted owner records."""

from __future__ import annotations

import json
from typing import Any

from ...contracts import ObjectRef
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    capability_unavailable,
    invalid_input,
    permission_denied,
    reference_not_found,
    stale_revision,
)
from .dispatch import ExecutionFlowDispatchService
from .task_form import FORM_OBJECT_TYPE, BranchTaskFormService
from .workflow_evidence import read_execution_evidence

_BRANCH = "execution_flow_dispatch_branch"
_RECENT_RECEIPT_SEQUENCES = 256


class _WorkflowSnapshot:
    """Limit the form, contract and dispatch validators to the same Store view."""

    def __init__(self, store, as_of):
        self.store, self.as_of = store, as_of
        self.project_id, self.conn = store.project_id, store.conn

    def get_head(self, kind, object_id, pointer):
        return self.store.get_head(kind, object_id, pointer, as_of_seq=self.as_of)

    def get_revision(self, ref):
        return self.store.get_revision(ref, as_of_seq=self.as_of)

    def head_as_of(self, kind, object_id, pointer, as_of):
        return self.store.head_as_of(kind, object_id, pointer, min(as_of, self.as_of))


def _exact_row(store, raw, object_type):
    ref = ObjectRef.from_dict(raw)
    if ref.project_id != store.project_id or ref.object_type != object_type:
        raise KernelError(invalid_input("workflow requires a local exact task reference"))
    row = store.get_revision(ref)
    if row is None:
        raise KernelError(reference_not_found("workflow task revision does not exist"))
    if row["digest"] != raw.get("digest"):
        raise KernelError(artifact_digest_mismatch("workflow task digest differs from stored revision"))
    return ref, row


def _heads(store, object_type, as_of, limit, *, task_id):
    # The two workflow record types have project visibility. Linked source
    # records still go through Store exact-reference and lifecycle checks.
    owners = {"task": task_id, "seq": as_of, "project": store.project_id,
              "type": object_type, "limit": limit}
    if object_type == FORM_OBJECT_TYPE:
        owner = "json_extract(r.payload_json, '$.task_ref.object_id') = :task"
    else:
        owner = """((json_extract(r.payload_json, '$.task_form_ref.object_type') = 'task'
                    AND json_extract(r.payload_json, '$.task_form_ref.object_id') = :task)
                   OR EXISTS (SELECT 1 FROM revision f WHERE f.project_id=r.project_id
                    AND f.type=:form_type AND json_extract(r.payload_json, '$.task_form_ref.object_type')=f.type
                    AND f.object_id=json_extract(r.payload_json, '$.task_form_ref.object_id')
                    AND f.revision_id=json_extract(r.payload_json, '$.task_form_ref.revision_id')
                    AND f.commit_seq<=:seq AND json_extract(f.payload_json, '$.task_ref.object_id')=:task))"""
        owners["form_type"] = FORM_OBJECT_TYPE
    rows = store.conn.execute(
        "SELECT h.object_id, r.revision_id, r.payload_json, r.digest, h.head_version "
        "FROM entity e JOIN head_history h ON (h.project_id,h.type,h.object_id)=(e.project_id,e.type,e.object_id) "
        "  AND h.pointer_name='current' AND h.commit_seq=(SELECT MAX(x.commit_seq) FROM head_history x "
        "      WHERE (x.project_id,x.type,x.object_id,x.pointer_name)=(e.project_id,e.type,e.object_id,'current') "
        "        AND x.commit_seq<=:seq) "
        "JOIN revision r ON (r.project_id,r.type,r.object_id,r.revision_id)=(h.project_id,h.type,h.object_id,h.revision_id) "
        f"WHERE e.project_id=:project AND e.type=:type AND ({owner}) ORDER BY e.object_id LIMIT :limit",
        owners,
    )
    return [(ObjectRef(store.project_id, object_type, oid, revision), json.loads(raw), digest, version)
            for oid, revision, raw, digest, version in rows]


def _receipts(store, refs, as_of, limit):
    if not refs:
        return []
    pairs = ",".join("(?,?)" for _ in refs)
    identities = tuple(value for pair in sorted(refs) for value in pair)
    sql = (
        "SELECT receipt_json FROM command_receipt WHERE commit_seq BETWEEN ? AND ? AND EXISTS ("
        "  SELECT 1 FROM json_each(receipt_json, '$.object_refs') ref "
        "  WHERE (json_extract(ref.value, '$.object_type'), json_extract(ref.value, '$.object_id')) "
        f"    IN (VALUES {pairs})) ORDER BY commit_seq DESC LIMIT ?"
    )

    def read(lower, upper, count):
        return [json.loads(raw) for raw, in store.conn.execute(sql, (lower, upper, *identities, count))]

    # Favor recent activity without dropping older receipts for quiet tasks.
    boundary = max(0, as_of - _RECENT_RECEIPT_SEQUENCES)
    receipts = read(boundary + 1, as_of, limit)
    if boundary and len(receipts) < limit:
        receipts.extend(read(0, boundary, limit - len(receipts)))
    return receipts


def _issue(error, role, source_ref):
    if error.related_refs:
        ref = error.related_refs[0]
        source_ref = ref.to_dict() if isinstance(ref, ObjectRef) else ref
    return {"code": error.code, "reason": error.message, "role": role, "sourceRef": source_ref}


def _eligibility(issue, role, source_ref, *, access_issue=None):
    blocker = access_issue or issue
    result = {"available": blocker is None, **(blocker or {"reason": None, "role": role, "sourceRef": source_ref})}
    if access_issue and issue and issue["reason"] != access_issue["reason"]:
        result["issue"] = issue
    return result


def _branch_template(action, item):
    body = item["payload"]
    return {"schema": "protocol-1.1/execution_flow.dispatch." + action,
            "payload": {"batch_id": body["batch_id"], "branch_id": body["branch_id"]},
            "expected_heads": item["expectedHeads"]}


def _send_issue(dispatch, item, *, records_only):
    if item["dispatchIssue"] is not None:
        return item["dispatchIssue"]
    branch = item["payload"]
    try:
        dispatch._assert_unsent_branch(branch)
    except KernelError as exc:
        return _issue(exc.error, "dispatch_confirmer", item["objectRef"])
    if records_only:
        return None
    try:
        if not callable(getattr(dispatch.dispatch_adapter, "send", None)):
            raise KernelError(capability_unavailable("no trusted host dispatch adapter is configured"))
        dispatch._send_host(branch)
    except KernelError as exc:
        role = "host_operator" if exc.error.code in {"CAPABILITY_UNAVAILABLE", "REQUIRED_FACT_UNKNOWN"} else "design_owner"
        return _issue(exc.error, role, branch["task_form_ref"])
    return None


def _reconcile_issue(dispatch, item, *, records_only):
    body = item["payload"]
    adapter = dispatch.dispatch_adapter
    if body["send_status"] in {"pending", "unknown"}:
        if not body.get("send_key"):
            return _issue(invalid_input("uncertain send has no recorded send identity"), "dispatch_confirmer", item["objectRef"])
        if records_only or (dispatch.trusted_host_principals.get(body["owner_principal"]) and callable(getattr(adapter, "query_send", None))):
            return None
        error = capability_unavailable("trusted handoff query is unavailable")
    elif body.get("attempt_intent_ref"):
        if records_only or callable(getattr(adapter, "reconcile", None)) or callable(getattr(adapter, "observe", None)):
            return None
        error = capability_unavailable("trusted host observation is unavailable")
    else:
        return _issue(invalid_input("branch has no uncertain send or bound attempt to reconcile"),
                      "dispatch_confirmer", item["objectRef"])
    return _issue(error, "host_operator", item["objectRef"])


def _create_issue(dispatch, form):
    if form["sourceIssue"] is not None:
        return form["sourceIssue"]
    branch_id = form["payload"]["branch"]["branch_id"]
    if dispatch.store.get_head(_BRANCH, branch_id, "current") is not None:
        return _issue(stale_revision("dispatch branch id already exists"), "design_owner", form["objectRef"])
    return None


def _create_template(dispatch, forms, task_ref, as_of, *, records_only):
    first = forms[0]["payload"]
    shared = ("task_ref", "design_packet_ref", "baseline_ref", "acceptance_ref", "module_refs")
    if any(any(form["payload"][field] != first[field] for field in shared) for form in forms[1:]):
        raise KernelError(invalid_input("one dispatch batch must share task, design, baseline, acceptance and module revisions"))
    form_refs = [form["objectRef"] for form in forms]
    branch_ids = [form["payload"]["branch"]["branch_id"] for form in forms]
    if len(set(branch_ids)) != len(branch_ids):
        raise KernelError(invalid_input("branch ids must be unique within a dispatch batch"))
    dispatch._require_batch_coverage([{"task_form_ref": ref} for ref in form_refs], first["acceptance_ref"])
    if not records_only:
        roots = [root for ref in form_refs if (root := dispatch._prepared_branch_root(ref)) is not None]
        if len(set(roots)) != len(roots):
            raise KernelError(invalid_input("Native dispatch branches require distinct prepared strategy roots"))
    return {"schema": "protocol-1.1/execution_flow.dispatch.create", "payload": {
        "batch_id": "batch-" + task_ref.object_id[:96] + "-" + str(as_of), "form_refs": form_refs,
    }}


def _dispatch_actions(dispatch, forms, branches, task_ref, as_of, access_issue):
    templates = {}
    branch_templates = {"send": [], "reconcile": []}
    eligibility = {"forms": {}, "branches": {}}
    pending_forms = []
    for form in forms:
        issue = _create_issue(dispatch, form)
        eligibility["forms"][form["objectRef"]["object_id"]] = {
            "create": _eligibility(issue, "dispatch_confirmer", form["objectRef"], access_issue=access_issue),
        }
        if issue is None:
            pending_forms.append(form)
    create_issue = None
    if pending_forms:
        try:
            template = _create_template(dispatch, pending_forms, task_ref, as_of, records_only=access_issue is not None)
        except KernelError as exc:
            for form in pending_forms:
                issue = _issue(exc.error, "design_owner", form["objectRef"])
                eligibility["forms"][form["objectRef"]["object_id"]]["create"] = _eligibility(
                    issue, "dispatch_confirmer", form["objectRef"], access_issue=access_issue)
                create_issue = issue
        else:
            if access_issue is None:
                templates["create"] = template
    create_issue = access_issue or create_issue
    capabilities = {"create": {"available": "create" in templates,
                               "reason": create_issue["reason"] if create_issue else
                               (None if "create" in templates else "Current frozen forms are required")}}
    for action, check, role in (("send", _send_issue, "dispatch_confirmer"),
                                ("reconcile", _reconcile_issue, "host_operator")):
        for item in branches:
            issue = check(dispatch, item, records_only=access_issue is not None)
            branch_id = item["payload"]["branch_id"]
            eligibility["branches"].setdefault(branch_id, {})[action] = _eligibility(
                issue, role, item["objectRef"], access_issue=access_issue)
            if issue is None and access_issue is None:
                branch_templates[action].append(_branch_template(action, item))
        if branch_templates[action]:
            templates[action] = branch_templates[action][0]
        fallback = "An unsent current branch is required" if action == "send" else "An uncertain send or bound attempt is required"
        capabilities[action] = {"available": bool(branch_templates[action]),
                                "reason": access_issue["reason"] if access_issue else
                                (None if branch_templates[action] else fallback)}
    return capabilities, templates, branch_templates, eligibility


def task_workflow(services, scope, payload, *, as_of_seq: int, include_execution_evidence=False,
                  check_ref=None, snapshot_only=False) -> dict[str, Any]:
    store = services.store
    snapshot = _WorkflowSnapshot(store, as_of_seq)
    task_ref, task_row = _exact_row(snapshot, payload["task_ref"], "task")
    limit = payload.get("limit", 100)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
        raise KernelError(invalid_input("workflow limit must be between 1 and 100"))
    forms = []
    form_service = BranchTaskFormService(snapshot)
    for ref, body, digest, version in _heads(store, FORM_OBJECT_TYPE, as_of_seq, limit + 1, task_id=task_ref.object_id):
        pin = {**ref.to_dict(), "digest": digest}
        source_issue = None
        try:
            form_service.require_work_corrections(form_service.validated_exact_payload(pin, require_current=True))
        except KernelError as exc:
            source_issue = _issue(exc.error, "design_owner", pin)
        forms.append({"objectRef": pin, "payload": body, "sourceIssue": source_issue,
                      "sourceState": "stale" if source_issue else "current",
                      "headVersion": str(version)})
    forms_truncated = len(forms) > limit
    forms = forms[:limit]

    branches = []
    live_dispatch = services.execution_flow_dispatch
    dispatch = ExecutionFlowDispatchService(snapshot, dispatch_adapter=live_dispatch.dispatch_adapter,
                                            trusted_host_principals=live_dispatch.trusted_host_principals)
    for ref, body, digest, version in _heads(store, _BRANCH, as_of_seq, limit + 1, task_id=task_ref.object_id):
        batch, _ = dispatch._load_batch(body["batch_id"])
        if batch["task_form_ref"]["object_id"] != task_ref.object_id:
            continue
        dispatch._verify_pinned(batch, body, check_current=False)
        dispatch_issue = None
        try:
            dispatch._verify_pinned(batch, body, check_current=True)
        except KernelError as exc:
            dispatch_issue = _issue(exc.error, "design_owner", body["task_form_ref"])
        expected = {"object_ref": ref.to_dict(), "pointer_name": "current", "expected_head_version": str(version)}
        branches.append({"objectRef": {**ref.to_dict(), "digest": digest}, "payload": body,
                         "dispatchState": "stale" if dispatch_issue else "current", "dispatchIssue": dispatch_issue,
                         "pinnedTaskRef": batch["task_form_ref"],
                         "expectedHeads": [expected]})
    branches_truncated = len(branches) > limit
    branches = branches[:limit]
    expected_heads = [head for branch in branches for head in branch["expectedHeads"]]

    refs = {(item["objectRef"]["object_type"], item["objectRef"]["object_id"]) for item in [*forms, *branches]}
    receipts = _receipts(store, refs, as_of_seq, limit)
    current = snapshot.get_head("task", task_ref.object_id, "current")
    task_source_state = "current"
    live_task_ref = None
    live_task_body = task_row["payload"]
    if current is not None:
        live_ref = ObjectRef(store.project_id, "task", task_ref.object_id, current["revision_id"])
        live_row = snapshot.get_revision(live_ref)
        if live_row is not None:
            live_task_ref = {**live_ref.to_dict(), "digest": live_row["digest"]}
            live_task_body = live_row["payload"]
    if current is None or current["revision_id"] != task_ref.revision_id:
        try:
            form_service.contracts.assert_task_phase_lineage(
                payload["task_ref"], packet_ref=live_task_body.get("packet_ref"),
            )
            task_source_state = "phase_progressed"
        except KernelError:
            task_source_state = "stale"
    task_closed = live_task_body.get("phase") == "closed"
    access_issue = None
    if task_closed:
        access_issue = _issue(invalid_input("The task is closed"), "dispatch_confirmer", live_task_ref)
    elif snapshot_only:
        access_issue = _issue(stale_revision("A current workflow read is required"), "dispatch_confirmer", live_task_ref)
    elif "dispatch.confirm" not in scope.capabilities:
        access_issue = _issue(permission_denied("dispatch.confirm is required"), "dispatch_confirmer", live_task_ref)
    capabilities, templates, branch_templates, eligibility = _dispatch_actions(
        dispatch, forms, branches, task_ref, as_of_seq, access_issue)
    capabilities["freeze"] = {"available": False,
                              "reason": (access_issue["reason"] if task_closed or snapshot_only
                                         else "A complete design-owner draft template is required")}
    projection = {"schema": "workbench-workflow/1", "status": "available", "stale": task_source_state == "stale",
            "liveTaskRef": live_task_ref, "taskSourceState": task_source_state,
            "taskPhase": live_task_body.get("phase"), "terminalOutcome": live_task_body.get("terminal_outcome"),
            "completionKind": live_task_body.get("completion_kind"), "flowScope": live_task_body.get("flow_scope"),
            "designDraftCapability": not snapshot_only and not task_closed and "design.write" in scope.capabilities and task_source_state == "current",
            "projectId": store.project_id, "taskRef": {**task_ref.to_dict(), "digest": task_row["digest"]}, "asOf": str(as_of_seq),
            "expectedHeads": expected_heads, "capabilities": capabilities, "templates": templates,
            "branchTemplates": branch_templates, "eligibility": eligibility,
            "forms": forms, "branches": branches, "receipts": receipts,
            "coverage": {"limit": limit, "formsTruncated": forms_truncated, "branchesTruncated": branches_truncated,
                         "note": "Bounded task record projection; absence of a receipt is unknown"}}
    if include_execution_evidence:
        projection["executionEvidence"] = read_execution_evidence(store, scope, task_ref, forms, as_of_seq, limit,
                                                                 check_ref=check_ref)
    return projection
