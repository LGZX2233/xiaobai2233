"""Durable recovery coordinates for the DSH Workbench's local Store writes."""

from __future__ import annotations

import json
import re
from uuid import uuid4

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import (
    KernelError,
    idempotency_conflict,
    permission_denied,
    reference_not_found,
    required_fact_unknown,
    scope_mismatch,
)
from ..data.store.uow import UnitOfWork
from .execution_flow.candidates import PREPARE_CHECKED_CANDIDATE
from .execution_flow.retry import RECORD_RETRY
from .module_collaboration import ACTIONS as COLLABORATION_ACTIONS
from .module_collaboration import operation_target as collaboration_target
from .project_combination import CANDIDATE_ACTION, LOCK, LOCK_ID, PACKAGE_ACTION
from .project_workbench import (
    BASIS_DRAFT,
    BASIS_ID,
    CAPABILITY,
    CONTINUE_WORK,
    DOCUMENT,
    FORMAL_BINDING,
    INTAKE,
    MODULE,
    MODULE_PATCH_DEFINITION_FIELDS,
    MODULE_PATCH_PRESENTATION_FIELDS,
    MODULE_PROPOSAL_DECISION,
    NATIVE_INTENT_ACTIONS,
    PATCH_MODULE,
    REBASE_MODULE,
    REQUIREMENT,
    SAVE_DOCUMENT,
    WORK,
    _fields,
    _invalid,
    document_id,
    module_proposal_id,
)
from .security import require_scope
from .work_branch_decisions import BRANCH_DECISIONS

_KIND = "project_workbench_operation"
_REF = re.compile(r"op_(?:[0-9a-f]{32}|[0-9a-f]{64})\Z")
_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
_WORK_ACTIONS = {
    CONTINUE_WORK,
    "assign-work-deliverable", "update-work-deliverable",
    "prepare-formal-work", "discard-formal-preparation", "create-formal-root",
    "bind-work-conversation", "attach-work-source", "confirm-work-result", "end-work",
}
_BASIS_ACTIONS = {"publish-basis": REQUIREMENT, "save-basis-intake": INTAKE, "save-basis-draft": BASIS_DRAFT,
                  "import-basis-proposal": BASIS_DRAFT}
_TERMINAL = {"committed", "rejected"}
_LIMIT = 100
_PATCH_DEFINITION = "patch-module-definition"
_PATCH_PRESENTATION = "patch-module-presentation"
_PATCH_BOTH = "patch-module-both"
_PATCH_OVERLAP = {
    _PATCH_DEFINITION: (_PATCH_DEFINITION, _PATCH_BOTH),
    _PATCH_PRESENTATION: (_PATCH_PRESENTATION, _PATCH_BOTH),
    _PATCH_BOTH: (_PATCH_DEFINITION, _PATCH_PRESENTATION, _PATCH_BOTH),
}


def operation_ref(value):
    return isinstance(value, str) and _REF.fullmatch(value) is not None


class WorkbenchOperations:
    def __init__(self, store, scope, *, allowed_actions=None, excluded_actions=()):
        require_scope(store, scope, CAPABILITY)
        if not scope.session_id:
            raise KernelError(permission_denied("authenticated Workbench session is required"))
        self.store = store
        self.scope = scope
        self.allowed_actions = allowed_actions
        self.excluded_actions = excluded_actions

    def _permits(self, action):
        return action not in self.excluded_actions and (self.allowed_actions is None or action in self.allowed_actions)

    def _digest(self, action, payload):
        return sha256_digest({"action": action, "input": payload, "mode": self.scope.mode})

    def _pin(self, raw, *types):
        _fields(raw, ("project_id", "object_type", "object_id", "revision_id", "digest"))
        ref = ObjectRef.from_dict(raw)
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("operation target is outside the project"))
        if ref.object_type not in types:
            _invalid("operation target has the wrong type")
        row = self.store.get_revision(ref)
        if row is None or row["digest"] != raw["digest"]:
            raise KernelError(reference_not_found("exact operation target is unavailable"))
        return ref.object_type, ref.object_id, raw

    def _target(self, action, payload):
        if not isinstance(payload, dict):
            _invalid("invalid operation input")
        if action in {"save-business-module", PATCH_MODULE} and "moduleProposal" in payload:
            return MODULE_PROPOSAL_DECISION, module_proposal_id(payload["moduleProposal"]), None
        if action in COLLABORATION_ACTIONS:
            field, kind = collaboration_target(action)
            return self._pin(payload.get(field), kind)
        if action in _WORK_ACTIONS or action in NATIVE_INTENT_ACTIONS:
            return self._pin(payload.get("workRef"), WORK)
        if action in _BASIS_ACTIONS:
            return _BASIS_ACTIONS[action], BASIS_ID, None
        if action == CANDIDATE_ACTION:
            return LOCK, LOCK_ID, None
        if action in {PREPARE_CHECKED_CANDIDATE, RECORD_RETRY, *BRANCH_DECISIONS}:
            return self._pin(payload.get("workBindingRef"), FORMAL_BINDING)
        if action == REBASE_MODULE or action == PACKAGE_ACTION:
            return self._pin(payload.get("moduleRef"), MODULE)
        if action == "decide-business-impact":
            return self._pin(payload.get("targetRef"), MODULE, WORK)
        if action == SAVE_DOCUMENT:
            kind, module = payload.get("kind"), payload.get("moduleId")
            if kind not in {"architecture", "requirement"} or (module is not None and not _valid_key(module)):
                _invalid("invalid document operation target")
            return DOCUMENT, document_id(kind, module), None
        if action == PATCH_MODULE:
            key = payload.get("moduleId")
            if not _valid_key(key):
                _invalid("invalid module operation target")
            return MODULE, key, None
        if action in {"create-work", "save-business-module"}:
            kind = WORK if action == "create-work" else MODULE
            key = payload.get("moduleId" if action == "create-work" else "id")
            if key is not None and not _valid_key(key):
                _invalid("invalid operation target")
            return kind, key, None
        _invalid("unrecognized Workbench operation")

    def _load(self, ref):
        head = self.store.get_head(_KIND, ref, "current")
        if head is None:
            return None, None
        object_ref = ObjectRef(self.store.project_id, _KIND, ref, head["revision_id"])
        return self.store.get_revision(object_ref)["payload"], (object_ref, str(head["head_version"]))

    def _owned(self, ref):
        record, head = self._load(ref)
        if (record is None or record["principalId"] != self.scope.principal_id or record["sessionId"] != self.scope.session_id
                or not self._permits(record["action"])):
            raise KernelError(reference_not_found("operation is unavailable in this session"))
        return record, head

    def _write(self, handles, ref, record, head=None):
        parent, version = head if head else (None, "0")
        revision = handles.records.append_revision(_KIND, ref, record, f"{_KIND}.v1", parent_ref=parent)
        handles.records.publish_head(revision, "current", version)

    def _change(self, name, callback):
        key = f"workbench-recovery-{uuid4().hex}"
        context = CommandContext(self.scope, key, key, sha256_digest({"action": name}))
        result = UnitOfWork(self.store, context, f"workbench.operation-{name}").execute(callback)
        if result.status != "committed":
            raise KernelError(result.error)

    def _receipt(self, record):
        stored = self.store.get_receipt(record["principalId"], f"wb-{record['key']}")
        return stored["receipt"] if stored else None

    def _pending(self, condition, values, limit):
        return self.store.conn.execute(
            "SELECT h.object_id, r.payload_json, c.status FROM entity_head h"
            " JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
            " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
            " LEFT JOIN command_receipt c ON c.principal_id=json_extract(r.payload_json,'$.principalId')"
            " AND c.idempotency_key='wb-' || json_extract(r.payload_json,'$.key')"
            " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
            " AND NOT json_extract(r.payload_json,'$.closed') AND " + condition +
            " ORDER BY h.updated_seq DESC LIMIT ?",
            (self.store.project_id, _KIND, *values, limit),
        ).fetchall()

    def _describe(self, ref, record, *, receipt=None):
        result = {"ref": ref, "action": record["action"], "target": {
            "objectType": record["type"], "objectId": record["targetId"],
        }, "workId": record["workId"], "submitted": record["submitted"],
            "receiptAvailable": receipt in _TERMINAL}
        if "clientIntentId" in record:
            result["clientIntentId"] = record["clientIntentId"]
        for field in ("conversationId", "branchId", "attemptId"):
            if field in record:
                result[field] = record[field]
        return result

    def list(self, work_id=None):
        if work_id is not None and not _valid_key(work_id):
            _invalid("invalid work operation filter")
        condition = ("json_extract(r.payload_json,'$.principalId')=? AND json_extract(r.payload_json,'$.sessionId')=?"
                     " AND (? IS NULL OR json_extract(r.payload_json,'$.workId')=?)"
                     " AND (NOT json_extract(r.payload_json,'$.legacy') OR c.status IS NULL OR c.status='accepted')")
        params = [self.scope.principal_id, self.scope.session_id, work_id, work_id]
        for actions, operator in ((self.allowed_actions, "IN"), (self.excluded_actions, "NOT IN")):
            if actions:
                condition += " AND json_extract(r.payload_json,'$.action') " + operator + " (" + ",".join("?" for _ in actions) + ")"
                params.extend(sorted(actions))
        rows = self._pending(condition, params, _LIMIT + 1)
        operations = [self._describe(ref, json.loads(raw), receipt=status) for ref, raw, status in rows[:_LIMIT]]
        return {"operations": operations, "truncated": len(rows) > _LIMIT}

    def _legacy_ref(self, key):
        if not _valid_key(key):
            _invalid("invalid Workbench operation key")
        return "op_" + sha256_digest([self.scope.principal_id, key])

    def register(self, action, payload, *, legacy_key=None):
        if not self._permits(action):
            raise KernelError(permission_denied("operation is unavailable on this host entry"))
        kind, target_id, pin = self._target(action, payload)
        work_id = target_id if kind in {WORK, FORMAL_BINDING} and action != "create-work" else None
        intent_action = action in NATIVE_INTENT_ACTIONS or (
            action == "bind-work-conversation" and "clientIntentId" in payload
        )
        if intent_action:
            intent_id = payload.get("clientIntentId")
            if not _valid_key(intent_id):
                _invalid("invalid work conversation intent id")
            group = f"work-conversation:{intent_id}"
        else:
            group = "module-proposal-adoption" if kind == MODULE_PROPOSAL_DECISION else _operation_group(action, payload)
        ref = "op_" + uuid4().hex if legacy_key is None else self._legacy_ref(legacy_key)
        record = {"principalId": self.scope.principal_id, "sessionId": self.scope.session_id,
                  "action": action, "group": group, "type": kind, "targetId": target_id, "targetPin": pin,
                  "workId": work_id, "key": legacy_key or uuid4().hex, "legacy": legacy_key is not None,
                  "inputHash": self._digest(action, payload), "submitted": False, "closed": False}
        if intent_action:
            record["clientIntentId"] = intent_id
        if action in BRANCH_DECISIONS:
            record["conversationId"] = payload["conversationId"]
            record["branchId"] = self._pin(payload.get("branchRef"), "execution_flow_dispatch_branch")[1]
            record["attemptId"] = self._pin(payload.get("attemptRef", payload.get("previousAttemptRef")), "attempt")[1]

        def reserve(handles):
            existing, _ = self._load(ref)
            if existing:
                self._owned(ref)
                if existing["inputHash"] != record["inputHash"]:
                    raise KernelError(idempotency_conflict("original Workbench input changed"))
                return
            if legacy_key and self._receipt(record):
                raise KernelError(idempotency_conflict("historical key has no authenticated recovery registration"))
            # The durable intent head arbitrates these operations. A missing
            # generic receipt must not prevent reconciliation or cancellation.
            if not intent_action:
                overlapping = _PATCH_OVERLAP.get(group, (group,))
                condition = (
                    "json_extract(r.payload_json,'$.group') IN (" + ",".join("?" for _ in overlapping) + ")"
                    " AND json_extract(r.payload_json,'$.type')=? AND json_extract(r.payload_json,'$.targetId') IS ?"
                    " AND (c.status IS NULL OR c.status='accepted')"
                )
                if self._pending(condition, (*overlapping, kind, target_id), 1):
                    raise KernelError(required_fact_unknown("resolve the original Workbench operation first"))
            self._write(handles, ref, record)

        self._change("register", reserve)
        return self._describe(ref, record)

    def claim(self, ref, action, payload):
        record, _ = self._owned(ref)
        digest = self._digest(action, payload)
        if record["inputHash"] != digest:
            raise KernelError(idempotency_conflict("original Workbench input changed"))
        if record["closed"] or record["submitted"]:
            return None

        def reserve(handles):
            current, head = self._owned(ref)
            if current["closed"] or current["submitted"]:
                raise KernelError(required_fact_unknown("operation is no longer eligible for submission"))
            self._write(handles, ref, {**current, "submitted": True}, head)

        self._change("claim", reserve)
        return record["key"]

    def status(self, ref):
        legacy = not operation_ref(ref)
        pointer = self._legacy_ref(ref) if legacy else ref
        if legacy and self._load(pointer)[0] is None:
            previous = self.historical_receipt(ref)
            if previous is not None:
                return previous
        record, _ = self._owned(pointer)
        receipt = self._receipt(record)
        if receipt is None or receipt["status"] not in _TERMINAL:
            return None
        if not legacy:
            return {key: value for key, value in receipt.items() if key != "idempotency_key"}
        return receipt

    def historical_receipt(self, key, *, action=None, payload=None):
        """A pre-registration command can be reopened if its own audit pins the session."""
        if not _valid_key(key):
            _invalid("invalid Workbench operation key")
        row = self.store.conn.execute(
            "SELECT c.input_hash,c.receipt_json,c.command_kind FROM command_receipt c JOIN audit_event a"
            " ON a.command_id=c.command_id AND a.event_type=c.command_kind"
            " WHERE c.principal_id=? AND c.idempotency_key=? AND c.command_kind LIKE 'workbench.%'"
            " AND json_extract(a.payload,'$.sessionId')=? LIMIT 1",
            (self.scope.principal_id, f"wb-{key}", self.scope.session_id),
        ).fetchone()
        if row is None or not self._permits(row[2].removeprefix("workbench.")):
            return None
        if action is not None and row[0] != sha256_digest({"action": action, "input": payload}):
            raise KernelError(idempotency_conflict("original Workbench input changed"))
        return json.loads(row[1])

    def close(self, ref, *, cancel=False):
        if not operation_ref(ref):
            _invalid("an original Workbench operation reference is required")

        def settle(handles):
            record, head = self._owned(ref)
            if cancel:
                if record["submitted"]:
                    raise KernelError(required_fact_unknown("a submitted operation must be reconciled"))
            else:
                receipt = self._receipt(record)
                if receipt is None or receipt["status"] not in _TERMINAL:
                    raise KernelError(required_fact_unknown("authoritative operation receipt is unavailable"))
            if not record["closed"]:
                self._write(handles, ref, {**record, "closed": True}, head)

        self._change("cancel" if cancel else "acknowledge", settle)


def _valid_key(value):
    return isinstance(value, str) and _KEY.fullmatch(value) is not None


def _operation_group(action, payload):
    if action == CONTINUE_WORK:
        return action
    if action == "update-work-deliverable":
        ref = payload.get("expectedRef")
        if not isinstance(ref, dict) or not _valid_key(ref.get("object_id")):
            _invalid("expected an exact deliverable reference")
        return f"update-deliverable:{ref['object_id']}"
    if action == "assign-work-deliverable":
        return "assign-deliverable:" + sha256_digest(payload)
    if action in COLLABORATION_ACTIONS and "clientIntentId" in payload:
        intent_id = payload["clientIntentId"]
        if not _valid_key(intent_id):
            _invalid("invalid module collaboration intent id")
        return f"{action}:{intent_id}"
    if action != PATCH_MODULE:
        return "work" if action in _WORK_ACTIONS else action
    changes = payload.get("changes")
    _fields(changes, (), MODULE_PATCH_DEFINITION_FIELDS | MODULE_PATCH_PRESENTATION_FIELDS)
    if not changes:
        _invalid("no business module changes were supplied")
    if MODULE_PATCH_DEFINITION_FIELDS & changes.keys():
        return _PATCH_BOTH if MODULE_PATCH_PRESENTATION_FIELDS & changes.keys() else _PATCH_DEFINITION
    return _PATCH_PRESENTATION
