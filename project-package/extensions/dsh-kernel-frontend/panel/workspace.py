"""Read-only DSH adapter for the original Hannes Workbench projections."""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace

from project_kernel.application.context_render import MAX_RENDER_TOKENS, ContextRenderService
from project_kernel.application.delivery import DeliveryService
from project_kernel.application.delivery.common import _expired_at
from project_kernel.application.execution_flow.dispatch import ExecutionFlowDispatchService
from project_kernel.application.execution_flow.task_form import BranchTaskFormService
from project_kernel.application.execution_flow.workflow import task_workflow
from project_kernel.application.semantic_records import SemanticRecordService
from project_kernel.application.skill_observations import DIMENSIONS, LifecycleSkillBridge
from project_kernel.application.work_branch_decisions import (
    configured_decision_capabilities,
    native_decision_work_id,
)
from project_kernel.contracts import (
    ApprovalStatus,
    DeliveryState,
    EffectStatus,
    ObjectRef,
    sha256_digest,
)
from project_kernel.contracts.dto import ResolvedScope
from project_kernel.contracts.errors import (
    KernelError,
    invalid_input,
    permission_denied,
    reference_not_found,
)
from project_kernel.contracts.validation import validate_context_render_result
from project_kernel.data.queries.evidence_read import evidence_read
from project_kernel.data.queries.service import QueryService
from project_kernel.data.queries.watermarks import ReadEnvelope
from project_kernel.data.store.store import Store
from project_kernel.domain.delivery import iter_refs
from project_kernel.evidence import ArtifactStorage
from project_kernel.evidence.provider import FileEvidenceProvider
from project_kernel.interfaces.headless.module_collaboration import (
    COLLABORATION_KINDS,
    COLLABORATION_RECORD_TYPES,
    read_collaboration_record,
)
from project_kernel.interfaces.headless.project_directory import read_project_directory
from project_kernel.interfaces.headless.project_impact import read_project_impact
from project_kernel.interfaces.headless.project_lineage import LINK_TYPE
from project_kernel.interfaces.headless.project_workbench import (
    read_project_workbench,
    read_workbench_record,
)
from project_kernel.profile.view import ProfileLedgerReader

_LIMIT = 60
_CLOSEOUT_ARTIFACT_LIMIT = 8
_UNKNOWN = "未知"
_UNBOUND = "kernel-unbound"
_ID = re.compile(r"[A-Za-z0-9_.-]{1,160}")
_CONVERSATION_STATES = {"planning", "running", "human", "completed", "unknown"}
_TASK_STATUS = {
    "draft": "planning",
    "designing": "planning",
    "dispatch_ready": "planning",
    "executing": "running",
    "verifying": "running",
    "delivery_ready": "planning",
    "approval_pending": "human",
    "delivering": "running",
    "closed": "completed",
}


def _text(value, default=_UNKNOWN):
    return value[:3600] if isinstance(value, str) and value else default


def _strings(values):
    return [_text(value) for value in values[:32] if isinstance(value, str) and value]


def _ref_label(raw):
    if not isinstance(raw, dict):
        return _UNKNOWN
    return f"{raw['object_id']}@{raw['revision_id']}"


def _key(raw):
    return raw["object_type"], raw["object_id"], raw["revision_id"]


class Ledger:
    def __init__(self, store):
        self.store = store
        self.truncated = set()
        self._rows = {}

    def exact(self, raw, kind=None):
        if not isinstance(raw, dict) or raw.get("project_id") != self.store.project_id:
            return None
        if kind is not None and raw.get("object_type") != kind:
            return None
        try:
            ref = ObjectRef.from_dict(raw)
        except (KeyError, TypeError, ValueError):
            return None
        key = _key(raw)
        if key not in self._rows:
            row = self.store.get_revision(ref)
            if row is None:
                return None
            self._rows[key] = {"ref": {**ref.to_dict(), "digest": row["digest"]}, "body": row["payload"]}
        value = self._rows[key]
        if raw.get("digest", value["ref"]["digest"]) != value["ref"]["digest"]:
            return None
        return value

    def current(self, kind, object_id):
        if not isinstance(object_id, str) or not object_id:
            return None
        head = self.store.get_head(kind, object_id, "current")
        if head is None:
            return None
        return self.exact(ObjectRef(self.store.project_id, kind, object_id, head["revision_id"]).to_dict())

    def heads(self, kind, *, drafts=False):
        rows = self.store.conn.execute(
            """SELECT object_id, revision_id, pointer_name FROM entity_head
                WHERE project_id=? AND type=? AND (pointer_name='current' OR (? AND pointer_name='draft'))
                ORDER BY updated_seq DESC, object_id, pointer_name LIMIT ?""",
            (self.store.project_id, kind, drafts, _LIMIT + 1),
        ).fetchall()
        if len(rows) > _LIMIT:
            self.truncated.add(kind)
        seen = set()
        for object_id, revision_id, _pointer in rows[:_LIMIT]:
            if (object_id, revision_id) in seen:
                continue
            seen.add((object_id, revision_id))
            row = self.exact(ObjectRef(self.store.project_id, kind, object_id, revision_id).to_dict())
            if row is not None:
                yield row

    def source_state(self, row):
        kind, object_id, revision_id = _key(row["ref"])
        for pointer in ("current", "draft"):
            head = self.store.get_head(kind, object_id, pointer)
            if head is not None and head["revision_id"] == revision_id:
                return pointer
        return "history"


def _receipt_refs(store, principal, binding, command, kind):
    stored = store.get_receipt(principal, binding["receiptKey"])
    receipt = stored["receipt"] if stored else {}
    if (receipt.get("command") != command or receipt.get("status") not in {"accepted", "committed"}
            or receipt.get("store_id") != store.store_id):
        return []
    return [raw for raw in receipt.get("object_refs", [])
            if raw.get("project_id") == store.project_id and raw.get("object_type") == kind]


def _session_projection(store, principal, bindings):
    if not bindings:
        return [], {}, {}
    if bindings.get("projectId") != store.project_id or bindings.get("storeId") != store.store_id:
        raise ValueError("session binding scope mismatch")
    projected, by_task, by_requirement, seen = [], {}, {}, set()
    sessions = bindings.get("sessions")
    if not isinstance(sessions, list) or len(sessions) > _LIMIT:
        raise ValueError("session bindings must be bounded")
    for session in sessions:
        sid = session["id"]
        if sid == _UNBOUND or not _ID.fullmatch(sid) or sid in seen:
            raise ValueError("invalid or duplicate DSH session binding")
        seen.add(sid)
        status = session.get("status", "unknown")
        if status not in _CONVERSATION_STATES:
            status = "unknown"
        conversation = {
            "id": sid, "title": _text(session.get("title"), sid), "status": status,
            "taskIds": [], "requirementIds": [], "binding": "verified",
            "bindingCoverage": "verified" if session.get("bindingCoverage") == "verified" else "unknown",
        }
        projected.append(conversation)
        tasks = session.get("taskReceipts", [])
        requirements = session.get("requirementReceipts", [])
        if any(not isinstance(items, list) or len(items) > _LIMIT for items in (tasks, requirements)):
            raise ValueError("session receipt bindings must be bounded")
        for binding in tasks:
            refs = _receipt_refs(store, principal, binding, "task.create", "task")
            task_id = binding["taskId"]
            if any(raw["object_id"] == task_id for raw in refs):
                by_task.setdefault(task_id, set()).add(sid)
            else:
                conversation["bindingCoverage"] = "unknown"
        for binding in requirements:
            refs = _receipt_refs(store, principal, binding, "requirement.save", "requirement")
            ref = binding["ref"]
            if ref in refs:
                owners = by_requirement.setdefault(_key(ref), (ref, set()))[1]
                owners.add(sid)
            else:
                conversation["bindingCoverage"] = "unknown"
    ambiguous = set().union(
        *(owners for owners in by_task.values() if len(owners) > 1),
        *(owners for _, owners in by_requirement.values() if len(owners) > 1),
    )
    for conversation in projected:
        if conversation["id"] in ambiguous:
            conversation["bindingCoverage"] = "unknown"
    return projected, {
        task: next(iter(sessions)) for task, sessions in by_task.items() if len(sessions) == 1
    }, {
        sid: [ref for ref, owners in by_requirement.values() if owners == {sid}] for sid in seen
    }


def _view_id(prefix, row, suffix=""):
    return prefix + "-" + sha256_digest([row["ref"], suffix])[:24]


def _requirement(ledger, row):
    body, ref = row["body"], row["ref"]
    criteria = body.get("acceptance_items", [])
    acceptance_items = []
    remaining = 3600
    for item in criteria[:32]:
        if not remaining:
            break
        criterion = item["criterion"][:remaining]
        acceptance_items.append({**item, "criterion": criterion})
        remaining -= len(criterion)
    acceptance_truncated = len(acceptance_items) < len(criteria) or any(
        shown["criterion"] != original["criterion"] for shown, original in zip(acceptance_items, criteria)
    )
    return {"id": _view_id("req", row), "title": _text(body.get("title"), ref["object_id"]),
            "text": _text(body.get("source_text")), "status": ledger.source_state(row),
            "revision": ref["revision_id"], "check": "\n".join(_strings([item.get("criterion") for item in criteria]))[:3600] or _UNKNOWN,
            "requiredKnown": bool(criteria), "required": any(item.get("required") is True for item in criteria),
            "acceptanceItems": acceptance_items, "acceptanceItemsTruncated": acceptance_truncated,
            "sourceRef": f"{ref['project_id']}/requirement/{_ref_label(ref)} · SHA-256 {ref['digest']}",
            "objectRef": ref, "constraints": _strings(body.get("negative_requirements", []))}


def _plan(ledger, row, strategy, *, packet=False):
    body, ref = row["body"], row["ref"]
    sid = strategy["strategy_id"]
    source_state = ledger.source_state(row)
    scope = body.get("scope", {})
    scopes = [label + " " + "、".join(values) for label, values in (
        ("读", _strings(scope.get("read_paths", []))), ("写", _strings(scope.get("write_paths", []))),
    ) if values]
    risks = _strings(strategy.get("risks", []))
    checks = []
    for raw in strategy.get("acceptance_refs", [])[:32]:
        acceptance = ledger.exact(raw)
        if acceptance is not None:
            checks.extend(_strings([item.get("criterion") for item in acceptance["body"].get("acceptance_items", [])]))
    return {"id": _view_id("plan", row, sid), "title": _text(strategy.get("title"), sid),
            "revision": ref["revision_id"], "kind": f"{'执行包' if packet else '设计'} · {source_state}",
            "scope": "\n".join(scopes)[:3600] or _UNKNOWN, "checks": "\n".join(checks)[:3600] or _UNKNOWN,
            "risk": "\n".join(risks)[:3600] or _UNKNOWN,
            "budget": _ref_label(strategy.get("budget_ref", body.get("budget_ref"))),
            "steps": _strings([body.get("rationale"), strategy.get("hypothesis")]), "skills": [], "external": False,
            "objectRef": ref, "strategyId": sid, "sourceState": source_state}


def _owned_by(ledger, row, task_id):
    task = ledger.exact(row["body"].get("task_ref"), "task")
    return task is not None and task["ref"]["object_id"] == task_id


def _verified_candidate(ledger, basis, attempt):
    refs = basis.get("verification_refs", [])
    digest = basis.get("candidate_digest")
    if not digest or not isinstance(refs, list) or not 0 < len(refs) <= _LIMIT:
        return None
    candidate, reports = None, []
    for raw in refs:
        report = ledger.exact(raw, "verification")
        if report is None or ledger.source_state(report) != "current":
            return None
        facts = report["body"]
        manifest = ledger.exact(facts.get("candidate_manifest_ref"), "candidate_manifest")
        if (ledger.exact(facts.get("attempt_ref"), "attempt") != attempt
                or manifest is None or (candidate is not None and manifest != candidate)
                or ledger.exact(manifest["body"].get("attempt_ref"), "attempt") != attempt
                or facts.get("candidate_digest") != digest
                or manifest["body"].get("candidate_digest") != digest
                or manifest["body"].get("artifacts") != basis.get("artifacts")
                or facts.get("result") != "passed" or facts.get("validity") != "current"
                or facts.get("complete") is not True):
            return None
        candidate = manifest
        reports.append(report["ref"])
    return {"attemptRef": attempt["ref"], "candidateRef": candidate["ref"], "verificationRefs": reports}


def _closed_delivery(ledger, task):
    body, task_id = task["body"], task["ref"]["object_id"]
    if body.get("phase") != "closed" or body.get("terminal_outcome") != "delivered":
        return {}
    operation = ledger.exact(body.get("applied_operation_ref"), "delivery")
    archive = ledger.exact(body.get("archive_manifest_ref"), "archive_manifest")
    if operation is None or archive is None or operation["body"].get("status") != "applied":
        return {}
    op, operation_id = operation["body"], operation["ref"]["object_id"]
    snapshot = ledger.current("delivery_snapshot", op.get("snapshot_id"))
    if snapshot is None:
        return {}
    frozen = snapshot["body"]
    basis = frozen.get("body")
    if not isinstance(basis, dict):
        return {}
    snapshot_digest = frozen.get("digest")
    artifacts = basis.get("artifacts")
    if (op.get("operation_id") != operation_id or archive["body"].get("delivery_operation_refs") != [operation_id]
            or not snapshot_digest or op.get("digest") != snapshot_digest or sha256_digest(basis) != snapshot_digest
            or archive["body"].get("snapshot_digest") != snapshot_digest
            or not _owned_by(ledger, {"body": basis}, task_id)
            or not isinstance(artifacts, list) or archive["body"].get("artifacts") != artifacts):
        return {}

    result = {"delivery": {"state": "applied", "operationId": operation_id, "objectRef": operation["ref"],
                           "snapshotRef": snapshot["ref"], "archiveRef": archive["ref"],
                           "artifactCount": len(artifacts), "artifacts": artifacts[:_CLOSEOUT_ARTIFACT_LIMIT]}}
    approval = ledger.current("approval", op.get("approval_id"))
    if approval is not None:
        facts = approval["body"]
        if (facts.get("status") == "approved" and facts.get("operation_id") == operation_id
                and facts.get("snapshot_id") == op["snapshot_id"] and facts.get("snapshot_digest") == snapshot_digest):
            result["approval"] = {"state": "approved", "snapshotId": op["snapshot_id"], "objectRef": approval["ref"]}

    attempt = ledger.exact(basis.get("selected_attempt_ref"), "attempt")
    if attempt is not None and _owned_by(ledger, attempt, task_id):
        result["selectedCandidate"] = attempt["ref"]["object_id"]
        verification = _verified_candidate(ledger, basis, attempt)
        if verification is not None:
            result["closeoutVerification"] = verification
    return result


def _active_operation(ledger, approval, snapshot, task_id):
    facts = approval["body"]
    operation = ledger.current("delivery", facts.get("operation_id"))
    if operation is None:
        return None
    op, ref = operation["body"], operation["ref"]
    state, operation_id = op.get("status"), ref["object_id"]
    if (op.get("operation_id") != operation_id or op.get("approval_id") != approval["ref"]["object_id"]
            or op.get("task_id") not in (None, task_id) or op.get("snapshot_id") != snapshot["ref"]["object_id"]
            or op.get("digest") != snapshot["body"]["digest"] or state not in {item.value for item in DeliveryState}):
        return None
    result = {"state": state, "operationId": operation_id, "objectRef": ref}
    effect, observation = op.get("effect_status"), op.get("observation_status")
    if ((state, effect, observation) in {
            (DeliveryState.APPLIED.value, EffectStatus.APPLIED.value, "confirmed_applied"),
            (DeliveryState.FAILED.value, EffectStatus.ABSENT_FINAL.value, "confirmed_absent"),
        } or (state == DeliveryState.UNKNOWN.value and effect in {EffectStatus.UNKNOWN.value, EffectStatus.ABSENT_PENDING.value}
              and observation == "unknown")):
        result.update(effectStatus=effect, observationStatus=observation)
    return result


def _active_delivery_chain(ledger, owner, approval, task_ids):
    facts = approval["body"]
    state = facts.get("status")
    if (state not in {ApprovalStatus.PENDING.value, ApprovalStatus.APPROVED.value, ApprovalStatus.REJECTED.value}
            or facts.get("approval_id") != approval["ref"]["object_id"]):
        return None
    snapshot = ledger.current("delivery_snapshot", facts.get("snapshot_id"))
    if snapshot is None:
        return None
    frozen, snapshot_ref = snapshot["body"], snapshot["ref"]
    basis, digest = frozen.get("body"), frozen.get("digest")
    if (not isinstance(basis, dict) or basis.get("project_id") != ledger.store.project_id
            or frozen.get("status") != "frozen" or frozen.get("snapshot_id") != snapshot_ref["object_id"]
            or not digest or digest != facts.get("snapshot_digest") or digest != sha256_digest(basis)):
        return None
    task = ledger.exact(basis.get("task_ref"), "task")
    if task is None or (task_id := task["ref"]["object_id"]) not in task_ids:
        return None
    pins = frozen.get("reference_digests")
    if not isinstance(pins, dict):
        return None
    fixed_refs = []
    for raw in iter_refs(basis):
        pinned = ledger.exact(raw)
        key = ":".join(raw[field] for field in ("project_id", "object_type", "object_id", "revision_id"))
        if pinned is None or pinned["ref"]["digest"] != pins.get(key):
            return None
        if raw["object_type"] not in {"task", "attempt", "verification"}:
            fixed_refs.append(pinned["ref"])
    attempt = ledger.exact(basis.get("selected_attempt_ref"), "attempt")
    if attempt is None or not _owned_by(ledger, attempt, task_id):
        return None
    verification = _verified_candidate(ledger, basis, attempt)
    if verification is None or not owner._snapshot_eligible(frozen):
        return None

    operation = _active_operation(ledger, approval, snapshot, task_id) if facts.get("operation_id") else None
    if ((facts.get("operation_id") and (operation is None or state != ApprovalStatus.APPROVED.value))
            or (state != ApprovalStatus.REJECTED.value and operation is None and _expired_at(facts.get("expires_at")))):
        return None
    result = {"snapshotRef": snapshot_ref, "verification": verification,
              "approval": {"state": state, "snapshotId": snapshot_ref["object_id"], "objectRef": approval["ref"]}}
    evidence_mode = basis.get("evidence_mode")
    if state == ApprovalStatus.PENDING.value and evidence_mode in ("test", "production"):
        result["review"] = {"snapshotDigest": digest, "evidenceMode": evidence_mode,
                            "taskRef": task["ref"], "basisRefs": fixed_refs[:12],
                            "basisTruncated": len(fixed_refs) > 12, "expiresAt": facts.get("expires_at")}
    if operation is not None:
        result["operation"] = operation
    return task_id, result


def _active_delivery(ledger, tasks):
    """Read unique active candidates within the workspace's original Store snapshot."""
    task_ids = {row["ref"]["object_id"] for row in tasks if row["body"].get("phase") != "closed"}
    if not task_ids:
        return {}, {}
    approvals = list(ledger.heads("approval"))
    if "approval" in ledger.truncated:
        ledger.truncated.add("activeDelivery")
        return {}, {}

    owner = DeliveryService(ledger.store)
    by_task = {}
    rejected_by_task = {}
    for approval in approvals:
        try:
            chain = _active_delivery_chain(ledger, owner, approval, task_ids)
        except (KernelError, KeyError, TypeError, ValueError):
            continue
        if chain is not None:
            task_id, result = chain
            if result["approval"]["state"] == ApprovalStatus.REJECTED.value:
                rejected_by_task.setdefault(task_id, result["approval"])
            else:
                by_task.setdefault(task_id, []).append(result)
    active = {task_id: values[0] for task_id, values in by_task.items() if len(values) == 1}
    return active, {task_id: approval for task_id, approval in rejected_by_task.items() if task_id not in by_task}


def _published_rules(store, seq):
    """Expose current declarative revisions without implying packet adoption."""
    ledger = Ledger(store)
    rows = list(ledger.heads("rules"))
    items = []
    truncated = bool(ledger.truncated) or len(rows) > 16
    for row in rows[:16]:
        ref = row["ref"]
        head = store.get_head("rules", ref["object_id"], "current", as_of_seq=seq)
        if head is None or head["revision_id"] != ref["revision_id"]:
            continue
        body = row["body"]
        rules = body.get("data_rules", [])
        if not isinstance(rules, list):
            truncated = True
            continue
        truncated |= len(rules) > 24
        summary = []
        for rule in rules[:24]:
            if (not isinstance(rule, dict) or not isinstance(rule.get("rule_id"), str)
                    or not isinstance(rule.get("enabled"), bool)
                    or rule.get("effect") not in ("deny", "require_human", "warn")):
                truncated = True
                continue
            summary.append({"id": rule["rule_id"], "enabled": rule["enabled"], "effect": rule["effect"],
                            "reason": _text(rule.get("reason"))[:240]})
        items.append({
            "ref": ref, "effectiveSeq": str(head["updated_seq"]), "reason": _text(body.get("reason"))[:400],
            "rules": summary,
        })
    return {"schema": "published-rules/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(seq), "items": items, "truncated": truncated}


def _observation_assessment(observation, compared):
    result = {}
    for dimension in DIMENSIONS:
        score = observation["scores"].get(dimension)
        evidence = observation["evidence"].get(dimension, [])
        if dimension == "reuse_benefit" and not compared:
            score = None
        result[dimension] = {"score": score, "evidenceRefs": [item[:300] for item in evidence[:4]],
                             "nullReasons": ["no_control"] if dimension == "reuse_benefit" and not compared
                             else ["not_recorded"] if score is None else []}
    return result


def _formal_skill_usage(store, scope, seq, config):
    base = {"schema": "formal-skill-usage/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(seq), "items": []}
    if config is None:
        return {**base, "status": "unconfigured"}
    if config["projectId"] != store.project_id or config["storeId"] != store.store_id:
        return {**base, "status": "unavailable"}
    session = scope.session_id if config["sessionKey"] else None
    try:
        bridge = LifecycleSkillBridge(SemanticRecordService(store), journal_path=config["journalPath"],
                                     source_id=config["sourceId"], project_key=config["projectKey"],
                                     trusted_importer_principal=config["importerPrincipal"],
                                     source_session_key=config["sessionKey"])
        bridge.verify_read_source(scope)
        candidates = store.conn.execute(
            """SELECT h.object_id,h.revision_id FROM entity_head h JOIN revision r
               ON (r.project_id,r.type,r.object_id,r.revision_id)=(h.project_id,h.type,h.object_id,h.revision_id)
               WHERE h.project_id=? AND h.type='semantic_record' AND h.pointer_name='current' AND h.updated_seq<=?
                 AND r.principal_id=? AND json_extract(r.payload_json,'$.record_type')='skill'
                 AND json_extract(r.payload_json,'$.data_class')='project_fact'
                 AND json_extract(r.payload_json,'$.sections.schema')='skill_observation.v1'
                 AND json_extract(r.payload_json,'$.sections.origin.source_id')=?
                 AND json_extract(r.payload_json,'$.sections.origin.project_key')=?
                 AND (json_extract(r.payload_json,'$.scope')='project'
                      OR (json_extract(r.payload_json,'$.scope')='conversation'
                          AND json_extract(r.payload_json,'$.conversation_id')=?))
               ORDER BY h.updated_seq DESC,h.object_id LIMIT 25""",
            (store.project_id, seq, config["importerPrincipal"], config["sourceId"], config["projectKey"], session),
        ).fetchall()
        partial = len(candidates) > 24
        for oid, rid in candidates[:24]:
            ref = ObjectRef(store.project_id, "semantic_record", oid, rid)
            try:
                evidence = bridge.read_observation(scope, ref, as_of_seq=seq)
                verified = json.loads(evidence["content"])
            except (KernelError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
                partial = True
                continue
            entry = verified["payload"]
            section = entry["sections"]
            observed = section["observation"]
            outcome = observed.get("outcome") if isinstance(observed.get("outcome"), dict) else {}
            tool = observed.get("toolObservation") if isinstance(observed.get("toolObservation"), dict) else {}
            base["items"].append({
                "ref": {**ref.to_dict(), "digest": verified["revision_digest"]},
                "skillId": observed["skillId"], "version": observed["version"],
                "methodDigest": observed.get("bodyDigest") if section["method_exact"] else None,
                "scope": entry["scope"], "sessionId": session if entry["scope"] == "conversation" else None,
                "taskId": _text(observed.get("taskRef"), "")[:128] or None,
                "stage": _text(observed.get("observationType"), "")[:32] or None,
                "outcome": _text(outcome.get("status"), "")[:32] or None,
                "summary": _text(outcome.get("summary"), "")[:350],
                "tool": {"name": _text(tool.get("name"), "")[:120], "status": _text(tool.get("status"), "")[:32]}
                    if tool else None,
                "rationale": _text(observed.get("reason"), "")[:350],
                "correctionReason": _text((observed.get("correction") or {}).get("reason"), "")[:350]
                    if isinstance(observed.get("correction"), dict) else None,
                "journalSeq": section["origin"]["journal_seq"],
                "sourceRefs": [{**pin["ref"], "digest": pin["digest"]} for pin in entry["source_refs"]],
                "assessment": _observation_assessment(observed, evidence["comparison_verified"])
                    if section["method_exact"] else None,
            })
        return {**base, "status": "available", "truncated": partial}
    except (KernelError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        return {**base, "items": [], "status": "unavailable"}


def _workspace(store, config, bindings, seq):
    ledger = Ledger(store)
    conversations, session_by_task, requirement_refs_by_session = _session_projection(
        store, config["principal"], bindings,
    )
    grouped = {item["id"]: item for item in conversations}
    task_rows = list(ledger.heads("task"))
    requirement_rows = list(ledger.heads("requirement", drafts=True))
    design_rows = list(ledger.heads("design", drafts=True))
    packet_rows = list(ledger.heads("execution_packet", drafts=True))
    attempt_rows = list(ledger.heads("attempt"))
    active_deliveries, rejected_approvals = _active_delivery(ledger, task_rows)
    lineage_by_task = {}
    for row in ledger.heads(LINK_TYPE):
        body = row["body"]
        task = ledger.exact(body["task_ref"], "task")
        if task is None:
            continue
        source = body["source"]
        links = lineage_by_task.setdefault(task["ref"]["object_id"], [])
        if len(links) < 5:
            links.append({"ref": row["ref"], "taskRef": task["ref"], "sessionId": source["session_id"],
                          "endSeq": source["end_seq"], "hostState": source["host_state"],
                          "request": source["request"], "artifacts": body["artifact_observations"]})
        else:
            ledger.truncated.add(LINK_TYPE)
    requirement_index = {_view_id("req", row): _requirement(ledger, row) for row in requirement_rows}
    for session_id, refs in requirement_refs_by_session.items():
        for ref in refs:
            row = ledger.exact(ref)
            if row is not None:
                current_head = store.get_head("requirement", ref["object_id"], "current")
                if current_head is not None:
                    current_ref = ObjectRef(store.project_id, "requirement", ref["object_id"],
                                            current_head["revision_id"]).to_dict()
                    current = ledger.exact(current_ref)
                    if current is not None and current["body"].get("confirmed_from_ref") == {
                        key: value for key, value in ref.items() if key != "digest"
                    }:
                        row = current
                item = _requirement(ledger, row)
                requirement_index[item["id"]] = item
                grouped[session_id]["requirementIds"].append(item["id"])
            else:
                grouped[session_id]["bindingCoverage"] = "unknown"
    plan_index, tasks = {}, []
    for task in task_rows:
        task_ref, body = task["ref"], task["body"]
        task_id = task_ref["object_id"]
        if not _ID.fullmatch(task_id):
            continue
        related_attempts = [row for row in attempt_rows if _owned_by(ledger, row, task_id)]
        packets = {_key(row["ref"]): row for row in packet_rows if _owned_by(ledger, row, task_id)}
        for row in related_attempts:
            source = ledger.exact(row["body"].get("packet_ref"))
            if source is not None and _owned_by(ledger, source, task_id):
                packets.setdefault(_key(source["ref"]), source)
        sources = [*body.get("requirement_refs", [])]
        for row in packets.values():
            sources.extend(row["body"].get("requirement_refs", []))
        requirements = {_key(row["ref"]): row for raw in sources[:_LIMIT]
                        if (row := ledger.exact(raw)) is not None and row["ref"]["object_type"] == "requirement"}
        for row in requirement_rows:
            if any(raw.get("project_id") == store.project_id and raw.get("object_type") == "task"
                   and raw.get("object_id") == task_id and ledger.exact(raw) is not None
                   for raw in row["body"].get("source_refs", [])):
                requirements[_key(row["ref"])] = row
        req_ids = []
        for row in requirements.values():
            item = _requirement(ledger, row)
            requirement_index[item["id"]] = item
            req_ids.append(item["id"])
        designs = {_key(row["ref"]): row for row in design_rows
                   if any(raw.get("project_id") == store.project_id and _key(raw) in requirements
                          for raw in row["body"].get("requirement_refs", []))}
        for row in packets.values():
            source = ledger.exact(row["body"].get("design_ref"))
            if source is not None:
                designs.setdefault(_key(source["ref"]), source)
        plans = {}
        selections = set()
        for row in designs.values():
            for option in row["body"].get("options", [])[:_LIMIT]:
                item = _plan(ledger, row, option)
                plans[item["id"]] = item
                if item["sourceState"] == "current" and option["strategy_id"] == row["body"].get("selected_strategy_id"):
                    selections.add(item["id"])
        for row in packets.values():
            for option in row["body"].get("strategies", [])[:_LIMIT]:
                item = _plan(ledger, row, option, packet=True)
                plans[item["id"]] = item
        closeout = _closed_delivery(ledger, task)
        verified_attempt = closeout.get("closeoutVerification", {}).get("attemptRef")
        attempts = []
        for row in related_attempts:
            facts, attempt_ref = row["body"], row["ref"]
            packet = ledger.exact(facts.get("packet_ref"))
            if packet is None or not facts.get("strategy_id") or not _ID.fullmatch(attempt_ref["object_id"]):
                continue
            plan_id = _view_id("plan", packet, facts["strategy_id"])
            if plan_id not in plans:
                continue
            integration = ledger.exact(facts.get("integration_inputs_ref"))
            attempts.append({"id": attempt_ref["object_id"], "status": _text(facts.get("status"), "unknown"),
                             "plan": plan_id, "check": "passed" if attempt_ref == verified_attempt else "unknown",
                             "range": [0, 0], "rangeState": "unknown",
                             "objectRef": attempt_ref, "branchId": facts.get("dispatch_branch_id"),
                             "integrationInputsRef": integration["ref"] if integration is not None else None,
                             "childSessionId": facts.get("execution_handle_id") if facts.get("provider_id") == "dsh-native" else None})
        conversation = session_by_task.get(task_id, _UNBOUND)
        if conversation not in grouped:
            unbound = {"id": _UNBOUND, "title": "待核验的对话关联", "status": "unknown", "taskIds": []}
            grouped[_UNBOUND] = unbound
            conversations.append(unbound)
        grouped[conversation]["taskIds"].append(task_id)
        phase = body.get("phase")
        active_delivery = {"activeDelivery": active_deliveries[task_id]} if task_id in active_deliveries else {}
        rejected_approval = {"approval": rejected_approvals[task_id]} if task_id in rejected_approvals else {}
        tasks.append({"id": task_id, "title": _text(body.get("title"), task_id), "goal": _text(body.get("goal")),
                      "revision": task_ref["revision_id"], "status": _TASK_STATUS.get(phase, "unknown"),
                      "module": "", "phase": phase, "terminalOutcome": body.get("terminal_outcome"),
                      "conversationId": conversation, "requirementIds": req_ids, "planIds": list(plans),
                      "selectedPlan": next(iter(selections)) if len(selections) == 1 else None,
                      "attempts": attempts, "evidence": [], "task_ref": task_ref,
                      "sourceResults": lineage_by_task.get(task_id, []), **closeout, **active_delivery, **rejected_approval})
        plan_index.update(plans)
    for task_id, session_id in session_by_task.items():
        if task_id not in grouped[session_id]["taskIds"]:
            grouped[session_id]["bindingCoverage"] = "unknown"
    return {"projectId": store.project_id, "storeId": store.store_id, "asOf": str(seq),
            "conversations": conversations, "tasks": tasks, "requirements": list(requirement_index.values()),
            "plans": list(plan_index.values()), "versions": [], "backups": [],
            "coverage": {"truncated": sorted(ledger.truncated)}}


def _render_work_context(store, scope, request, watermark):
    work = read_project_directory(store, scope, kind="work-context", work_id=request["work_id"], as_of=watermark)
    pin = request["task_ref"]
    if pin != (work.get("formalBinding") or {}).get("taskRef"):
        raise KernelError(reference_not_found("formal work task does not match the requested pin"))
    budget = request["token_budget"]
    if type(budget) is not int or not 1 <= budget <= MAX_RENDER_TOKENS:
        raise KernelError(invalid_input("context render token budget is out of range"))
    payload = {"task_ref": ObjectRef.from_dict(pin).to_dict(), "purpose": "workbench-preview",
               "token_budget": budget, "model_context_limit": MAX_RENDER_TOKENS, "output_reserve": 0,
               "include": ["header", "task", "requirement", "acceptance", "design", "scope", "verification", "decisions"]}
    result = ContextRenderService(store, session_id=scope.session_id).render(payload, as_of_seq=watermark)
    validate_context_render_result(result)
    return result


def project(config, bindings=None, workflow_ref=None, impact=None, project_continuity=False, record_ref=None,
            current_conversation=None, directory=None, *, workflow_check=None, workflow_as_of=None,
            membership_admin=False, record_as_of=None, evidence=None, evidence_as_of=None,
            profile_view=False, context_render=None, context_as_of=None, skill_observations_source=None):
    can_read = "project.read" in config.get("capabilities", [])
    if not can_read and (record_ref is not None or directory is not None or workflow_ref is not None or evidence is not None
                         or profile_view or context_render is not None):
        raise KernelError(permission_denied("workbench project read is not authorized"))
    path = Path(config["store_path"])
    if not can_read or not path.is_absolute() or not path.is_file():
        return {"status": "unavailable", "data": None, "reason": "项目读取入口未就绪"}
    store = Store.open_project(path, config["project_id"], config["store_id"], read_only=True)
    try:
        with QueryService(store)._read_tx():
            seq = store.conn.execute("SELECT COALESCE(MAX(commit_seq), 0) FROM commit_log").fetchone()[0]
            collaboration_record = (record_ref is not None and record_ref.get("object_type") in COLLABORATION_RECORD_TYPES)
            decision_read = directory is not None and directory.get("kind") == "work-branch-decisions"
            intent_read = collaboration_record or (directory is not None and (
                directory.get("kind") == "work-session-intent" or directory.get("kind") in COLLABORATION_KINDS
            )) or decision_read
            # Intent reads use the same authenticated Workbench principal and session as continuity writes.
            principal = "dsh-workbench-operator" if intent_read else config["principal"]
            capabilities = {"project.read", "project.admin"} if intent_read and membership_admin else {"project.read"}
            if decision_read:
                capabilities.update(configured_decision_capabilities(config))
            scope = ResolvedScope(store.project_id, store.store_id, principal, frozenset(capabilities),
                                  config["mode"], session_id=current_conversation if intent_read or context_render is not None else None)
            if directory is not None:
                return {"status": "available", "data": read_project_directory(store, scope, **directory)}
            if record_ref is not None:
                seq = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(record_as_of)
                if collaboration_record:
                    return {"status": "available", "data": read_collaboration_record(store, scope, record_ref, seq)}
                return {"status": "available", "data": read_workbench_record(store, record_ref, seq)}
            if evidence is not None:
                root = Path(config["artifact_root"]) if config.get("artifact_root") else None
                storage = (ArtifactStorage(root, create=False, quarantine=False)
                           if root is not None and root.is_absolute() and root.is_dir() else None)
                provider = FileEvidenceProvider(store, artifact_storage=storage) if storage is not None else None
                watermark = (ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(evidence_as_of)
                             if evidence_as_of is not None else None)
                pin = evidence.get("artifact_ref", {})
                if pin.get("digest") is not None:
                    ref = ObjectRef.from_dict(pin)
                    row = store.get_revision(ref, as_of_seq=watermark)
                    if row is None or row["digest"] != pin["digest"]:
                        raise KernelError(reference_not_found("exact artifact revision cannot be verified"))
                return {"status": "available", "data": evidence_read(store, evidence, provider=provider, as_of_seq=watermark),
                        "projectId": store.project_id, "storeId": store.store_id, "asOf": str(watermark if watermark is not None else seq)}
            if profile_view:
                root = Path(config["profile_root"]) if config.get("profile_root") else None
                identity = {"projectId": store.project_id, "storeId": store.store_id}
                if root is None or not root.is_absolute() or not root.is_dir():
                    return {"status": "unavailable", "reason": "当前宿主未配置项目认知画像账本。", **identity}
                try:
                    reader = ProfileLedgerReader(root, store=store)
                    ledger_path = reader.ledger_path.resolve(strict=True)
                    if not ledger_path.is_relative_to(root.resolve(strict=True)) or ledger_path.stat().st_size > 256 * 1024:
                        return {"status": "unavailable", "reason": "项目认知画像账本超过工作台读取范围。", **identity}
                    data = reader.view(scope)
                except (KernelError, OSError):
                    return {"status": "unavailable", "reason": "已配置的项目认知画像账本暂不可读。", **identity}
                return {"status": "available", "data": data, **identity}
            if context_render is not None:
                identity = {"projectId": store.project_id, "storeId": store.store_id}
                if config.get("enable_context_render_v2") is not True:
                    return {"status": "unavailable", "reason": "当前宿主未启用上下文拼接。", **identity}
                if not current_conversation or context_as_of is None:
                    raise KernelError(invalid_input("context render requires a bound conversation and watermark"))
                watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(context_as_of)
                data = _render_work_context(store, scope, context_render, watermark)
                return {"status": "available", "data": data, **identity}
            if impact is not None:
                return read_project_impact(store, scope, **impact)
            if workflow_ref is not None:
                seq = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(workflow_as_of)
                services = SimpleNamespace(store=store, execution_flow_dispatch=ExecutionFlowDispatchService(store),
                                           execution_flow_task_forms=BranchTaskFormService(store))
                result = task_workflow(services, scope, {"task_ref": workflow_ref, "limit": 25},
                                       as_of_seq=seq, include_execution_evidence=True, check_ref=workflow_check,
                                       snapshot_only=workflow_as_of is not None)
                return {**result, "storeId": store.store_id}
            data = _workspace(store, config, bindings, seq)
            try:
                data["projectImpact"] = read_project_impact(store, scope, as_of_seq=seq, limit=16)
            except (KernelError, sqlite3.Error, ValueError):
                data["projectImpact"] = {"status": "unavailable", "reason": "项目影响读取失败"}
            if project_continuity:
                data["projectContinuity"] = read_project_workbench(store, seq, current_conversation)
                decision_scope = ResolvedScope(store.project_id, store.store_id, "dsh-workbench-operator",
                                               frozenset({"project.read"}), config["mode"], session_id=current_conversation)
                data["projectContinuity"]["nativeBranchDecisionWorkId"] = native_decision_work_id(store, decision_scope)
                data["governanceRules"] = _published_rules(store, seq)
                observation_scope = ResolvedScope(store.project_id, store.store_id, config["principal"],
                                                  frozenset({"project.read"}), config["mode"],
                                                  session_id=current_conversation)
                data["formalSkillUsage"] = _formal_skill_usage(store, observation_scope, seq, skill_observations_source)
            return {"status": "available", "data": data}
    finally:
        store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("bindings", type=Path, nargs="?")
    parser.add_argument("--bindings-stdin", action="store_true")
    parser.add_argument("--project-continuity", action="store_true")
    parser.add_argument("--current-conversation")
    parser.add_argument("--skill-observations-source", type=json.loads)
    parser.add_argument("--membership-admin", action="store_true")
    parser.add_argument("--workflow-check", type=json.loads)
    parser.add_argument("--workflow-as-of")
    parser.add_argument("--project-record-as-of")
    parser.add_argument("--evidence-as-of")
    parser.add_argument("--context-as-of")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--workflow", type=json.loads)
    operation.add_argument("--impact", type=json.loads)
    operation.add_argument("--project-record", type=json.loads)
    operation.add_argument("--evidence-read", type=json.loads)
    operation.add_argument("--profile-view", action="store_true")
    operation.add_argument("--context-render", type=json.loads)
    operation.add_argument("--project-directory", type=json.loads)
    args = parser.parse_args()
    try:
        if (args.workflow_check is not None or args.workflow_as_of is not None) and args.workflow is None:
            raise ValueError("workflow options require a task reference")
        if (args.project_record_as_of is not None and args.project_record is None
                or args.evidence_as_of is not None and args.evidence_read is None
                or args.context_as_of is not None and args.context_render is None):
            raise ValueError("read watermark requires the matching read")
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if args.bindings_stdin:
            bindings = json.loads(sys.stdin.read(128001))
        else:
            bindings = json.loads(args.bindings.read_text(encoding="utf-8-sig")) if args.bindings else None
        value = project(config, bindings, args.workflow, args.impact, args.project_continuity, args.project_record,
                        args.current_conversation, args.project_directory, workflow_check=args.workflow_check,
                        membership_admin=args.membership_admin,
                        workflow_as_of=args.workflow_as_of, record_as_of=args.project_record_as_of,
                        evidence=args.evidence_read, evidence_as_of=args.evidence_as_of, profile_view=args.profile_view,
                        context_render=args.context_render, context_as_of=args.context_as_of,
                        skill_observations_source=args.skill_observations_source)
        encoded = json.dumps(value, ensure_ascii=True, separators=(",", ":"))
        if len(encoded) > (1024 * 1024 - 1 if args.evidence_read is not None else 780000):
            raise ValueError("workspace projection exceeds its size limit")
    except KernelError as error:
        encoded = json.dumps({"status": "unavailable", "data": None, "code": error.error.code,
                              "reason": "工作台投影暂不可读"})
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        encoded = json.dumps({"status": "unavailable", "data": None, "reason": "工作台投影暂不可读"})
    print(encoded)


if __name__ == "__main__":
    main()
