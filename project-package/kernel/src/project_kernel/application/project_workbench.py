"""Project workbench facts written by an authenticated host, outside formal task phases."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import replace
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from uuid import uuid4

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import (
    KernelError,
    SafeDetail,
    idempotency_conflict,
    invalid_input,
    permission_denied,
    reference_not_found,
    required_fact_unknown,
    scope_mismatch,
    stale_revision,
)
from ..data.store.uow import UnitOfWork
from ..domain.flow import closed_is_terminal
from .design.service import DesignService
from .security import require_scope

CAPABILITY = "host.project-workbench.write"
OUTLINE_CAPABILITY = "host.project-workbench.outline"
REQUIREMENT = "business_requirement"
BASIS_DRAFT = "business_requirement_draft"
INTAKE = "business_requirement_intake"
MODULE = "business_module"
PRESENTATION = "business_module_presentation"
MODULE_PROPOSAL_DECISION = "business_module_proposal_decision"
DOCUMENT = "project_document"
SAVE_DOCUMENT = "save-project-document"
REBASE_MODULE = "rebase-business-module"
PATCH_MODULE = "patch-business-module"
MODULE_PATCH_DEFINITION_FIELDS = frozenset({"responsibility", "addDependencies", "removeDependencies"})
MODULE_PATCH_PRESENTATION_FIELDS = frozenset({"name", "parentId", "archived"})
WORK = "project_work"
CONTINUE_WORK = "continue-work"
WORK_CONTINUATION = "project_work_continuation"
SEND_INTENT = "project_work_send_intent"
FORMAL_BINDING = "project_work_formal_binding"
FORMAL_PREPARATION = "project_work_formal_preparation"
NATIVE_BINDING = "project_work_native_binding"
NATIVE_INTENT = "project_work_native_intent"
MODULE_CONVERSATION_INTENT = "module_conversation_intent"
RESERVE_NATIVE = "reserve-work-conversation"
CLAIM_NATIVE = "claim-work-conversation"
CANCEL_NATIVE = "cancel-work-conversation"
RECORD_NATIVE = "record-work-conversation-native"
NATIVE_INTENT_ACTIONS = frozenset({RESERVE_NATIVE, CLAIM_NATIVE, CANCEL_NATIVE, RECORD_NATIVE})
_NATIVE_SESSION_LIMIT = 24
SOURCE = "project_work_source"
OUTCOME = "project_outcome_review"
IMPACT_DECISION = "business_basis_impact_decision"
BASIS_ID = "overview"
_BASIS = BASIS_ID
_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
_SESSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
_REFERENCE_FIELDS = {"project_id", "object_type", "object_id", "revision_id", "digest"}
_PIN_DIGEST = re.compile(r"[a-f0-9]{64}\Z")
_PRODUCT_OPEN = re.compile(r"^```product-progress[ \t]*\r?$", re.MULTILINE)
_PRODUCT_BLOCK = re.compile(r"^```product-progress[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$", re.MULTILINE)
_PROOF_CONCLUSIONS = frozenset({"verified", "not_met", "needs_followup"})
_MAX_FILE_BYTES = 2 * 1024 * 1024
_WORK_DOCUMENT_SLOTS = {
    "project-requirement": "projectRequirementRef",
    "project-architecture": "projectArchitectureRef",
    "module-architecture": "moduleArchitectureRef",
    "module-requirement": "moduleRequirementRef",
}


def _invalid(message):
    raise KernelError(invalid_input(message))


def _fields(value, required, optional=()):
    if not isinstance(value, dict) or not set(required) <= value.keys() <= set(required) | set(optional):
        _invalid("unexpected or missing project workbench fields")


def _text(value, maximum, *, empty=False):
    if not isinstance(value, str) or len(value) > maximum or (not empty and not value.strip()):
        _invalid("invalid or oversized project workbench text")
    return value.strip()


def _texts(values, limit, width):
    if not isinstance(values, list) or len(values) > limit:
        _invalid("invalid or oversized project workbench list")
    return [_text(value, width) for value in values]


def _id(prefix):
    return f"{prefix}_{uuid4().hex}"


def _exact(ref, row):
    return {**ref.to_dict(), "digest": row["digest"]}


def _is_module_id(value):
    return isinstance(value, str) and _KEY.fullmatch(value) is not None


def module_proposal_id(proposal):
    _fields(proposal, ("sessionId", "messageId", "messageDigest", "requirementRef", "requirement"))
    if (not isinstance(proposal["sessionId"], str) or not _SESSION.fullmatch(proposal["sessionId"])
            or not isinstance(proposal["messageId"], str) or not _SESSION.fullmatch(proposal["messageId"])
            or not isinstance(proposal["messageDigest"], str) or not _PIN_DIGEST.fullmatch(proposal["messageDigest"])):
        _invalid("invalid module proposal message reference")
    _text(proposal["requirement"], 1000)
    return sha256_digest([proposal["sessionId"], proposal["messageId"]])


def _check_dependency_cycles(module_ids, dependencies):
    visited = set()
    for module_id in module_ids:
        pending = [(module_id, False)]
        active = set()
        while pending:
            candidate, visited_children = pending.pop()
            if visited_children:
                active.remove(candidate)
                visited.add(candidate)
            elif candidate in active:
                _invalid("business module dependencies contain a cycle")
            elif candidate not in visited:
                active.add(candidate)
                pending.append((candidate, True))
                pending.extend((dependency, False) for dependency in dependencies(candidate))


def _basis_payload(data):
    return {"title": _text(data["title"], 160), "goal": _text(data["goal"], 2000),
            "scope": _text(data["scope"], 4000, empty=True),
            "criteria": _texts(data["criteria"], 12, 500), "nonGoals": _texts(data["nonGoals"], 12, 500)}


def _criterion_ids(selected, criteria):
    valid = [f"requirement-{index}" for index in range(1, len(criteria) + 1)]
    if (not isinstance(selected, list) or len(selected) > len(valid)
            or any(not isinstance(item, str) or item not in valid for item in selected)
            or len(set(selected)) != len(selected)):
        _invalid("module criterion IDs must be unique entries in this requirement revision")
    return [item for item in valid if item in selected]


def _acceptance_title(requirement, target_id):
    criteria = next((requirement[key] for key in ("criteria", "acceptance_items", "acceptanceItems")
                     if requirement.get(key) is not None), [])
    if not isinstance(criteria, list):
        _invalid("the fixed requirement does not provide a readable acceptance list")
    matches = []
    for index, entry in enumerate(criteria, 1):
        criterion_id = f"requirement-{index}"
        if isinstance(entry, dict):
            criterion_id = next((entry[key] for key in ("id", "item_id", "key") if entry.get(key) is not None), criterion_id)
            entry = next((entry[key] for key in ("text", "criterion", "title") if entry.get(key) is not None), None)
        if criterion_id == target_id and isinstance(entry, str) and entry.strip():
            matches.append(entry.strip())
    if len(matches) != 1:
        _invalid("the acceptance item is not uniquely defined by the fixed requirement")
    return matches[0]


def _product_title(body, target_id):
    block = _PRODUCT_BLOCK.search(body)
    declaration = None
    if block and len(_PRODUCT_OPEN.findall(body)) == 1:
        try:
            declaration = json.loads(block[1], parse_constant=lambda token: _invalid("invalid product declaration"))
        except (ValueError, RecursionError):
            pass
    if not isinstance(declaration, dict) or declaration.get("schema") != "product-progress/1":
        _invalid("the project architecture has no unambiguous product declaration")
    objects = declaration.get("objects")
    if not isinstance(objects, list):
        _invalid("the project architecture has no unambiguous product declaration")
    titles = {}
    for item in objects:
        if not isinstance(item, dict):
            _invalid("invalid product declaration")
        item_id, title = item.get("id"), item.get("title")
        if (not isinstance(item_id, str) or not _SESSION.fullmatch(item_id) or item_id in titles
                or not isinstance(title, str) or not title.strip()):
            _invalid("invalid or duplicate product object")
        titles[item_id] = title.strip()
    if target_id not in titles:
        _invalid("the object is absent from the selected project architecture")
    return titles[target_id]


def document_id(kind, module_id):
    return f"module.{module_id}.{kind}" if module_id is not None else f"project.{kind}"


def module_display_ids(store, limit, *, include_archived=True, as_of=None):
    """Order the directory by the stable presentation placement, including early records."""
    rows = store.conn.execute(
        "SELECT h.object_id FROM head_history h"
        " JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
        " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
        " JOIN revision first ON first.project_id=h.project_id AND first.type=h.type"
        " AND first.object_id=h.object_id AND first.ordinal=1"
        " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
        " AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j"
        " WHERE (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)"
        " AND (? IS NULL OR j.commit_seq<=?))"
        " AND (? OR NOT COALESCE(json_extract(r.payload_json, '$.archived'),0))"
        " ORDER BY COALESCE(json_extract(r.payload_json, '$.order[0]'),first.commit_seq),"
        " COALESCE(json_extract(r.payload_json, '$.order[1]'),(SELECT CAST(item.key AS INTEGER)"
        " FROM audit_event a, json_each(a.object_refs) item WHERE a.commit_seq=first.commit_seq"
        " AND a.event_type IN ('workbench.publish-basis','workbench.save-business-module')"
        " AND json_extract(item.value,'$.object_type')=first.type"
        " AND json_extract(item.value,'$.object_id')=first.object_id LIMIT 1),0),h.object_id LIMIT ?",
        (store.project_id, PRESENTATION, as_of, as_of, include_archived, limit),
    ).fetchall()
    return [row[0] for row in rows]


class ProjectWorkbenchService:
    """Persist UI intentions and source relationships using existing Store revisions and CAS."""

    def __init__(self, store, scope, root: Path, read_artifact):
        require_scope(store, scope, CAPABILITY)
        self.store = store
        self.scope = scope
        self.root = root
        self.read_artifact = read_artifact

    def _key(self, operation_key):
        if not isinstance(operation_key, str) or not _KEY.fullmatch(operation_key):
            _invalid("invalid operation key")
        return f"wb-{operation_key}"

    def operation(self, operation_key):
        stored = self.store.get_receipt(self.scope.principal_id, self._key(operation_key))
        return stored["receipt"] if stored else None

    def execute(self, action, operation_key, payload, *, source=None):
        from . import work_deliverables

        writers = {
            work_deliverables.ASSIGN: partial(work_deliverables.assign, self),
            work_deliverables.UPDATE: partial(work_deliverables.update, self),
            "publish-basis": self._publish_basis,
            "save-basis-intake": self._save_basis_intake,
            "save-basis-draft": self._save_basis_draft,
            "save-model-outline": self._save_model_outline,
            "import-basis-proposal": self._import_basis_proposal,
            "save-business-module": self._save_module,
            PATCH_MODULE: self._patch_module,
            SAVE_DOCUMENT: self._save_document,
            REBASE_MODULE: self._rebase_module,
            "decide-business-impact": self._decide_impact,
            "create-work": self._create_work,
            CONTINUE_WORK: self._continue_work,
            "prepare-formal-work": self._prepare_formal_work,
            "discard-formal-preparation": self._discard_formal_preparation,
            "create-formal-root": self._create_formal_root,
            "bind-work-conversation": self._bind_work_conversation,
            RESERVE_NATIVE: self._reserve_native,
            CLAIM_NATIVE: self._claim_native,
            CANCEL_NATIVE: self._cancel_native,
            RECORD_NATIVE: self._record_native,
            "attach-work-source": self._attach_source,
            "confirm-work-result": self._confirm_result,
            "end-work": self._end_work,
        }
        writer = writers.get(action)
        if writer is None or not isinstance(payload, dict):
            _invalid("invalid project workbench action")
        if action == "save-model-outline":
            require_scope(self.store, self.scope, OUTLINE_CAPABILITY)
        key = self._key(operation_key)
        identity = {"action": action, "input": payload}
        if action in {work_deliverables.ASSIGN, work_deliverables.UPDATE}:
            identity["sessionId"] = self.scope.session_id
        context = CommandContext(self.scope, key, key, sha256_digest(identity))

        def write(handles):
            if action in {"attach-work-source", "save-basis-intake", "import-basis-proposal", "bind-work-conversation", "end-work",
                          "save-business-module", PATCH_MODULE}:
                refs = writer(handles, payload, source)
            elif action == "create-formal-root":
                refs = writer(handles, payload, context)
            else:
                refs = writer(handles, payload)
            handles.outcome.object_refs = tuple(refs)
            handles.audit(f"workbench.{action}", {"sessionId": self.scope.session_id},
                          object_refs=[ref.to_dict() for ref in refs])

        unit = UnitOfWork(self.store, context, f"workbench.{action}")
        receipt = unit.execute(write).to_dict()
        if action == CLAIM_NATIVE and unit.did_commit and receipt["status"] == "committed":
            # Only this invocation may start the host effect. Stored receipts
            # deliberately contain no dispatch permission.
            receipt["dispatchGranted"] = True
        return receipt

    def _current(self, kind, object_id):
        head = self.store.get_head(kind, object_id, "current")
        if head is None:
            return None
        ref = ObjectRef(self.store.project_id, kind, object_id, head["revision_id"])
        return ref, self.store.get_revision(ref), str(head["head_version"])

    def _check_head(self, kind, object_id, pin):
        current = self._current(kind, object_id)
        if pin is not None:
            if not isinstance(pin, dict) or set(pin) != _REFERENCE_FIELDS:
                _invalid("expected an exact project workbench reference")
            if pin["project_id"] != self.store.project_id:
                raise KernelError(scope_mismatch("reference belongs to another project"))
        if pin != (_exact(*current[:2]) if current else None):
            raise KernelError(stale_revision("project workbench head changed"))
        return current

    def _save(self, handles, kind, object_id, payload, current=None):
        if current is not None and current[1]["payload"] == payload:
            return current[0]
        ref = handles.records.append_revision(kind, object_id, payload, f"{kind}.v1",
                                              parent_ref=current[0] if current else None)
        handles.records.publish_head(ref, "current", current[2] if current else "0")
        return ref

    def _publish_basis(self, handles, data):
        _fields(data, ("expectedRef", "title", "goal", "scope", "criteria", "nonGoals"), ("modules", "draftRef"))
        requirement = self._check_head(REQUIREMENT, _BASIS, data["expectedRef"])
        body = _basis_payload(data)
        if requirement is not None:
            previous = requirement[1]["payload"]
            for key in ("adoptedDraftRef", "intakeRef", "plan", "assumptions"):
                if key in previous:
                    body[key] = previous[key]
        if data.get("draftRef") is not None:
            _, draft_row, _ = self._check_head(BASIS_DRAFT, _BASIS, data["draftRef"])
            draft = draft_row["payload"]
            if "intakeRef" in draft:
                self._check_head(INTAKE, _BASIS, draft["intakeRef"])
            if draft.get("baseRef") != data["expectedRef"]:
                raise KernelError(stale_revision("the proposed outline used an older published basis"))
            body.update({"adoptedDraftRef": data["draftRef"], "intakeRef": draft.get("intakeRef"),
                         "plan": draft.get("plan", []), "assumptions": draft.get("assumptions", [])})
        requested = data.get("modules", [])
        if not isinstance(requested, list) or len(requested) > 16:
            _invalid("too many modules in one project revision")
        ref = self._save(handles, REQUIREMENT, _BASIS, body, requirement)
        requirement_ref = _exact(ref, self.store.get_revision(ref))
        refs = [ref]
        seen = set()
        for index, item in enumerate(requested):
            _fields(item, ("name", "responsibility"),
                    ("id", "expectedRef", "expectedPresentationRef", "parentId", "dependencies", "criterionIds"))
            module_id = item.get("id", _id("bm"))
            if not isinstance(module_id, str) or not _KEY.fullmatch(module_id) or module_id in seen:
                _invalid("invalid or duplicate business module ID")
            seen.add(module_id)
            assignment = None
            if "criterionIds" in item:
                assignment = {"requirementRef": requirement_ref, "criterionIds": _criterion_ids(item["criterionIds"], body["criteria"])}
            refs.extend(self._write_module(handles, module_id, item, requirement_ref, index, assignment=assignment))
        self._check_module_graphs(seen)
        return refs

    def _save_basis_intake(self, handles, data, source):
        _fields(data, (), ("text", "sourceSession", "endSeq", "expectedRef"))
        expected = self._check_head(INTAKE, _BASIS, data.get("expectedRef"))
        text = data.get("text", "")
        if not isinstance(text, str) or len(text) > 12000:
            _invalid("the original project intake is oversized or invalid")
        requested_source = "sourceSession" in data or "endSeq" in data
        if requested_source and (not isinstance(source, dict) or source.get("sessionId") != data.get("sourceSession")
                                 or source.get("endSeq") != data.get("endSeq")):
            _invalid("the selected dialogue range could not be verified")
        if not text.strip() and not requested_source:
            _invalid("provide a project description or an authorized dialogue range")
        pointer = None
        if requested_source:
            pointer = {"sessionId": source["sessionId"], "startSeq": source["request"]["seq"],
                       "endSeq": source["endSeq"], "textSeq": source.get("textSeq"),
                       "requestDigest": source["request"].get("digest"), "textDigest": source.get("textDigest")}
        return [self._save(handles, INTAKE, _BASIS, {"text": text, "source": pointer}, expected)]

    def outline_input(self):
        require_scope(self.store, self.scope, OUTLINE_CAPABILITY)
        intake = self._current(INTAKE, _BASIS)
        basis = self._current(REQUIREMENT, _BASIS)
        draft = self._current(BASIS_DRAFT, _BASIS)
        module_ids = module_display_ids(self.store, 49, include_archived=False)
        modules = []
        for module_id in module_ids[:48]:
            semantic = self._current(MODULE, module_id)
            presentation = self._current(PRESENTATION, module_id)
            if semantic is None or presentation is None:
                continue
            display = presentation[1]["payload"]
            if not display.get("archived"):
                modules.append({"id": module_id, "name": display["name"],
                                "responsibility": semantic[1]["payload"]["responsibility"][:240],
                                "expectedRef": _exact(*semantic[:2]), "expectedPresentationRef": _exact(*presentation[:2])})
        return {"intake": {"ref": _exact(*intake[:2]), **intake[1]["payload"]} if intake else None,
                "currentBasis": {"ref": _exact(*basis[:2]), **basis[1]["payload"]} if basis else None,
                "expectedDraftRef": _exact(*draft[:2]) if draft else None,
                "existingModules": modules, "existingModulesTruncated": len(module_ids) > 48}

    def _import_basis_proposal(self, handles, data, source):
        locator_fields = ("sessionId", "messageId", "messageDigest")
        _fields(data, (*locator_fields, "intakeRef", "baseRef", "expectedDraftRef"), ("moduleRefs",))
        _fields(source, (*locator_fields, "proposal"), ("initialRequest",))
        locator = {key: data[key] for key in locator_fields}
        if (any(source[key] != value for key, value in locator.items())
                or any(not isinstance(data[key], str) or not _SESSION.fullmatch(data[key])
                       for key in ("sessionId", "messageId"))
                or not isinstance(data["messageDigest"], str) or not _PIN_DIGEST.fullmatch(data["messageDigest"])):
            _invalid("the source of the basis proposal could not be verified")
        proposal = source["proposal"]
        _fields(proposal, ("title", "goal", "scope", "criteria", "nonGoals", "modules", "plan", "assumptions"))
        pins = data.get("moduleRefs", [])
        if (not isinstance(pins, list) or len(pins) > 16 or not isinstance(proposal["modules"], list)
                or len(proposal["modules"]) > 16):
            _invalid("invalid proposal module references")
        by_id = {}
        for pin in pins:
            _fields(pin, ("id", "expectedRef", "expectedPresentationRef"))
            if not _is_module_id(pin["id"]) or pin["id"] in by_id:
                _invalid("invalid or duplicate source module")
            by_id[pin["id"]] = pin
        modules = []
        for item in proposal["modules"]:
            _fields(item, ("name", "responsibility"), ("id", "criterionIds"))
            if "id" in item:
                if not _is_module_id(item["id"]) or item["id"] not in by_id:
                    _invalid("existing module needs its original version references")
                item = {**item, **by_id.pop(item["id"])}
            modules.append(item)
        if by_id:
            _invalid("unexpected module references")
        # A later discovery may legitimately use the same intake. An already
        # consumed reply must never replace its successor, even under a new operation key.
        used = self.store.conn.execute(
            "SELECT 1 FROM revision WHERE project_id=? AND type=? AND object_id=?"
            " AND json_extract(payload_json,'$.sourceMessage.sessionId')=?"
            " AND json_extract(payload_json,'$.sourceMessage.messageId')=? LIMIT 1",
            (self.store.project_id, BASIS_DRAFT, _BASIS, locator["sessionId"], locator["messageId"]),
        ).fetchone()
        if used:
            raise KernelError(stale_revision("this proposal reply has already been imported"))
        original_request = source.get("initialRequest")
        if original_request is not None:
            discussion_id = "xiaobai-project-discussion-" + sha256_digest([self.store.project_id, self.scope.store_id])[:32]
            _fields(original_request, ("messageId", "messageDigest"))
            if (locator["sessionId"] != discussion_id
                    or not isinstance(original_request["messageId"], str)
                    or not re.fullmatch(r"[0-9]{1,16}", original_request["messageId"])
                    or not re.fullmatch(r"[0-9]{1,16}", locator["messageId"])
                    or int(original_request["messageId"]) >= int(locator["messageId"])
                    or not isinstance(original_request["messageDigest"], str)
                    or not _PIN_DIGEST.fullmatch(original_request["messageDigest"])):
                _invalid("the first project proposal needs an archived user request")
        values = {key: data[key] for key in ("intakeRef", "baseRef", "expectedDraftRef")}
        return self._save_model_outline(handles, {**proposal, **values, "modules": modules},
                                        message=locator, original_request=original_request)

    def _save_model_outline(self, handles, data, *, message=None, original_request=None):
        _fields(data, ("expectedDraftRef", "baseRef", "intakeRef", "title", "goal", "scope", "criteria", "nonGoals",
                       "modules", "plan", "assumptions"))
        if data["intakeRef"] is None and data["baseRef"] is None and original_request is None:
            _invalid("prepare a proposal from an exact project intake or published basis")
        self._check_head(INTAKE, _BASIS, data["intakeRef"])
        self._check_head(REQUIREMENT, _BASIS, data["baseRef"])
        draft = self._check_head(BASIS_DRAFT, _BASIS, data["expectedDraftRef"])
        if not isinstance(data["modules"], list) or len(data["modules"]) > 16:
            _invalid("the proposed module list exceeds its supported bound")
        basis = _basis_payload(data)
        modules = []
        seen = set()
        for module in data["modules"]:
            _fields(module, ("name", "responsibility"), ("id", "expectedRef", "expectedPresentationRef", "criterionIds"))
            proposed = {"name": _text(module["name"], 160), "responsibility": _text(module["responsibility"], 2400)}
            if "criterionIds" in module:
                proposed["criterionIds"] = _criterion_ids(module["criterionIds"], basis["criteria"])
            if "id" in module:
                module_id = module["id"]
                if (not isinstance(module_id, str) or not _KEY.fullmatch(module_id) or module_id in seen
                        or module.get("expectedRef") is None or module.get("expectedPresentationRef") is None):
                    _invalid("reused module requires a unique known identity and exact source versions")
                semantic = self._check_head(MODULE, module_id, module["expectedRef"])
                presentation = self._check_head(PRESENTATION, module_id, module["expectedPresentationRef"])
                if presentation[1]["payload"].get("archived"):
                    raise KernelError(stale_revision("the referenced module has been archived"))
                seen.add(module_id)
                proposed.update({"id": module_id, "expectedRef": module["expectedRef"],
                                 "expectedPresentationRef": module["expectedPresentationRef"],
                                 "parentId": presentation[1]["payload"]["parentId"],
                                 "dependencies": semantic[1]["payload"]["dependencies"]})
            modules.append(proposed)
        if not isinstance(data["plan"], list) or len(data["plan"]) > 16:
            _invalid("the proposed plan exceeds its supported bound")
        plan = []
        for item in data["plan"]:
            _fields(item, ("label", "timing"))
            if item["timing"] not in ("now", "later"):
                _invalid("unknown proposed plan timing")
            plan.append({"label": _text(item["label"], 500), "timing": item["timing"]})
        body = {**basis, "intakeRef": data["intakeRef"], "baseRef": data["baseRef"],
                "sourceKind": "native-model", "modules": modules, "plan": plan,
                "assumptions": _texts(data["assumptions"], 12, 500), "sessionId": self.scope.session_id}
        if message is not None:
            body.update(sourceKind="native-message", sourceMessage=message, sessionId=message["sessionId"])
        if original_request is not None:
            body["sourceUserMessage"] = original_request
        return [self._save(handles, BASIS_DRAFT, _BASIS, body, draft)]

    def _save_basis_draft(self, handles, data):
        _fields(data, ("expectedDraftRef", "baseRef", "title", "goal", "scope", "criteria", "nonGoals"))
        draft = self._check_head(BASIS_DRAFT, _BASIS, data["expectedDraftRef"])
        base_ref = data["baseRef"]
        if base_ref is not None:
            if not isinstance(base_ref, dict) or set(base_ref) != _REFERENCE_FIELDS:
                _invalid("draft basis needs an exact requirement reference")
            ref = ObjectRef.from_dict(base_ref)
            if ref.project_id != self.store.project_id or ref.object_type != REQUIREMENT or ref.object_id != _BASIS:
                raise KernelError(scope_mismatch("draft basis is outside the project requirement"))
            row = self.store.get_revision(ref)
            if row is None or row["digest"] != base_ref["digest"]:
                _invalid("draft basis is not available")
        return [self._save(handles, BASIS_DRAFT, _BASIS,
                           {**_basis_payload(data), "baseRef": base_ref, "sourceKind": "manual"}, draft)]

    def _module_proposal(self, data, source):
        if "moduleProposal" not in data:
            return None
        proposal = data["moduleProposal"]
        decision_id = module_proposal_id(proposal)
        if not isinstance(source, dict) or any(
                source.get(field) != proposal[field] for field in ("sessionId", "messageId", "messageDigest")):
            _invalid("the selected proposal message could not be verified")
        if proposal["requirementRef"] is None:
            _invalid("a published project requirement is required for module adoption")
        self._check_head(REQUIREMENT, _BASIS, proposal["requirementRef"])
        if proposal["sessionId"].startswith("xiaobai-project-discussion-"):
            discussion_id = "xiaobai-project-discussion-" + sha256_digest([self.store.project_id, self.scope.store_id])[:32]
            if proposal["sessionId"] != discussion_id:
                raise KernelError(scope_mismatch("proposal belongs to another project discussion"))
            intake = self._current(INTAKE, _BASIS)
            draft = self._current(BASIS_DRAFT, _BASIS)
            current_pin = "/".join((
                proposal["requirementRef"]["digest"],
                intake[1]["digest"] if intake else "none",
                draft[1]["digest"] if draft else "none",
            ))
            if source.get("basisPin") != current_pin:
                raise KernelError(stale_revision("the module proposal used an older project basis"))
        self._check_head(MODULE_PROPOSAL_DECISION, decision_id, None)
        return decision_id

    def _save_module_proposal(self, handles, decision_id, proposal, module_ref, disposition):
        return self._save(handles, MODULE_PROPOSAL_DECISION, decision_id, {
            "moduleRef": _exact(module_ref, self.store.get_revision(module_ref)),
            "disposition": disposition,
            "requirementRef": proposal["requirementRef"],
            "requirement": _text(proposal["requirement"], 1000),
            "source": {field: proposal[field] for field in ("sessionId", "messageId", "messageDigest")},
        })

    def _save_module(self, handles, data, source=None):
        _fields(data, ("name", "responsibility"),
                ("id", "expectedRef", "expectedPresentationRef", "parentId", "dependencies", "archived",
                 "moduleProposal"))
        decision_id = self._module_proposal(data, source)
        if decision_id and ("id" in data or data.get("archived")):
            _invalid("a newly adopted module proposal requires a new active module")
        module_id = data.get("id", _id("bm"))
        if not isinstance(module_id, str) or not _KEY.fullmatch(module_id):
            _invalid("invalid business module ID")
        basis = self._current(REQUIREMENT, _BASIS)
        refs = self._write_module(handles, module_id, data, _exact(*basis[:2]) if basis else None)
        self._check_module_graphs((module_id,))
        if decision_id:
            refs.append(self._save_module_proposal(handles, decision_id, data["moduleProposal"], refs[0], "created"))
        return refs

    def _patch_module(self, handles, data, source=None):
        _fields(data, ("moduleId", "changes"),
                ("expectedModuleRef", "expectedPresentationRef", "targetPresentationRef", "targetModuleRefs",
                 "moduleProposal"))
        decision_id = self._module_proposal(data, source)
        module_id, changes = data["moduleId"], data["changes"]
        if not _is_module_id(module_id):
            _invalid("invalid business module ID")
        _fields(changes, (), MODULE_PATCH_DEFINITION_FIELDS | MODULE_PATCH_PRESENTATION_FIELDS)
        if not changes:
            _invalid("no business module changes were supplied")
        if decision_id and set(changes) != {"responsibility"}:
            _invalid("a merged proposal must state the resulting responsibility")
        if "archived" in changes and (len(changes) != 1 or type(changes["archived"]) is not bool):
            _invalid("module archiving or restoration requires its own boolean change")

        touch_definition = bool(MODULE_PATCH_DEFINITION_FIELDS & changes.keys())
        touch_presentation = bool(MODULE_PATCH_PRESENTATION_FIELDS & changes.keys())
        module_pin = self._patch_expected_pin(data, "expectedModuleRef", MODULE, module_id, touch_definition)
        display_pin = self._patch_expected_pin(
            data, "expectedPresentationRef", PRESENTATION, module_id, touch_presentation,
        )
        display = self._patch_current(PRESENTATION, module_id, display_pin if touch_presentation else None)
        display_body = display[1]["payload"]
        archived = self._patch_archived(display_body, module_id)
        if archived and changes.get("archived") is not False:
            raise KernelError(stale_revision("an archived business module must be restored before editing"))

        parent_id = changes.get("parentId")
        if parent_id is not None and (not _is_module_id(parent_id) or parent_id == module_id):
            _invalid("invalid business module parent ID")
        parent_pin = None
        if "targetPresentationRef" in data:
            if parent_id is None:
                _invalid("a target presentation reference requires a parent ID")
            parent_pin = self._patch_pin(data["targetPresentationRef"], PRESENTATION, parent_id)
        added, removed, target_pins = self._patch_dependency_changes(module_id, changes, data)

        updates = []
        if touch_definition:
            module = self._patch_current(MODULE, module_id, module_pin)
            body = dict(module[1]["payload"])
            if "responsibility" in changes:
                body["responsibility"] = _text(changes["responsibility"], 2400)
            if added or removed:
                self._patch_apply_dependencies(body, module_id, added, set(removed), target_pins)
            updates.append((MODULE, body, module))
        if touch_presentation:
            body = dict(display_body)
            if "name" in changes:
                body["name"] = _text(changes["name"], 160)
            if "archived" in changes and changes["archived"] != archived:
                body["archived"] = changes["archived"]
            if "parentId" in changes and ("parentId" not in body or body["parentId"] != parent_id):
                self._patch_check_parent(module_id, parent_id, parent_pin)
                body["parentId"] = parent_id
            updates.append((PRESENTATION, body, display))
        refs = [self._save(handles, kind, module_id, body, current) for kind, body, current in updates]
        if decision_id:
            refs.append(self._save_module_proposal(handles, decision_id, data["moduleProposal"], refs[0], "merged"))
        return refs

    def _patch_expected_pin(self, data, field, kind, module_id, required):
        if field in data:
            return self._patch_pin(data[field], kind, module_id)
        if required:
            _invalid(f"{field} is required for the requested changes")
        return None

    def _patch_pin(self, pin, kind, module_id=None):
        _fields(pin, _REFERENCE_FIELDS)
        if (any(not isinstance(pin[key], str) or not _SESSION.fullmatch(pin[key])
                for key in ("project_id", "revision_id"))
                or pin["object_type"] != kind or not _is_module_id(pin["object_id"])
                or (module_id is not None and pin["object_id"] != module_id)
                or not isinstance(pin["digest"], str) or not _PIN_DIGEST.fullmatch(pin["digest"])):
            _invalid("expected an exact business module reference for the pinned object")
        if pin["project_id"] != self.store.project_id:
            raise KernelError(scope_mismatch("reference belongs to another project"))
        return pin

    def _patch_current(self, kind, module_id, pin=None):
        current = self._current(kind, module_id)
        if current is None or current[1] is None or not isinstance(current[1]["payload"], dict):
            raise KernelError(required_fact_unknown(f"current {kind} for {module_id} is unavailable"))
        if pin is not None and pin != _exact(*current[:2]):
            raise KernelError(stale_revision(f"current {kind} for {module_id} changed"))
        return current

    @staticmethod
    def _patch_archived(display_body, module_id):
        archived = display_body.get("archived", False)
        if type(archived) is not bool:
            raise KernelError(required_fact_unknown(f"business module {module_id} archiving state is unavailable"))
        return archived

    def _patch_check_parent(self, module_id, parent_id, pin):
        if parent_id is None:
            return
        if pin is None:
            _invalid("a new parent requires its exact current presentation reference")
        target = self._patch_current(PRESENTATION, parent_id, pin)[1]["payload"]
        if self._patch_archived(target, parent_id):
            raise KernelError(stale_revision("the selected parent is archived"))
        seen = {module_id}
        while parent_id is not None:
            if parent_id in seen:
                _invalid("business module hierarchy contains a cycle")
            seen.add(parent_id)
            self._patch_current(MODULE, parent_id)
            next_parent = target.get("parentId")
            if "parentId" not in target or (next_parent is not None and not _is_module_id(next_parent)):
                raise KernelError(required_fact_unknown(f"parent of business module {parent_id} is unavailable"))
            parent_id = next_parent
            if parent_id is not None:
                target = self._patch_current(PRESENTATION, parent_id)[1]["payload"]

    def _patch_dependency_changes(self, module_id, changes, data):
        added = changes.get("addDependencies", [])
        removed = changes.get("removeDependencies", [])
        for values in (added, removed):
            if (not isinstance(values, list) or len(values) > 20 or not all(_is_module_id(value) for value in values)
                    or len(values) != len(set(values)) or module_id in values):
                _invalid("dependency changes require distinct business module IDs other than the source")
        if set(added).intersection(removed):
            _invalid("a dependency cannot be added and removed in the same patch")

        target_pins = data.get("targetModuleRefs", [])
        if not isinstance(target_pins, list) or len(target_pins) != len(added):
            _invalid("added dependencies require one exact module reference each")
        pins = {}
        for pin in target_pins:
            self._patch_pin(pin, MODULE)
            pins[pin["object_id"]] = pin
        if pins.keys() != set(added):
            _invalid("dependency target references must match the added module IDs")
        return added, removed, pins

    @staticmethod
    def _patch_dependencies(body, module_id):
        current = body.get("dependencies")
        if not isinstance(current, list) or not all(_is_module_id(value) for value in current):
            raise KernelError(required_fact_unknown(f"dependencies of business module {module_id} are unavailable"))
        return current

    def _patch_apply_dependencies(self, body, module_id, added, removed, pins):
        previous = self._patch_dependencies(body, module_id)
        dependencies = [dep for dep in previous if dep not in removed]
        dependencies += [dep for dep in added if dep not in dependencies]
        if len(dependencies) > 20:
            _invalid("a business module can have at most 20 dependencies")
        for target_id in added:
            self._patch_current(MODULE, target_id, pins[target_id])
            target = self._patch_current(PRESENTATION, target_id)[1]["payload"]
            if self._patch_archived(target, target_id):
                raise KernelError(stale_revision(f"dependency target {target_id} is archived"))
        if dependencies != previous:
            def links(candidate):
                if candidate == module_id:
                    return dependencies
                module = self._patch_current(MODULE, candidate)[1]["payload"]
                self._patch_current(PRESENTATION, candidate)
                return self._patch_dependencies(module, candidate)

            _check_dependency_cycles((module_id,), links)
            body["dependencies"] = dependencies

    def _save_document(self, handles, data):
        _fields(data, ("kind", "moduleId", "title", "body", "expectedRef"),
                ("expectedModuleRef", "expectedProjectRequirementRef", "expectedProjectArchitectureRef",
                 "projectArchitectureRef", "expectedModuleArchitectureRef", "moduleArchitectureRef"))
        kind, module_id = data["kind"], data["moduleId"]
        if kind not in ("architecture", "requirement"):
            _invalid("project document kind must be architecture or requirement")
        if module_id is None and kind == "requirement":
            _invalid("the public project requirement is written through publish-basis")
        if module_id is not None and (not isinstance(module_id, str) or not _KEY.fullmatch(module_id)):
            _invalid("invalid business module ID for project document")
        _text(data["body"], 12000)
        title = _text(data["title"], 160)
        object_id = document_id(kind, module_id)
        current = self._check_head(DOCUMENT, object_id, data["expectedRef"])
        payload = {"kind": kind, "moduleId": module_id, "title": title, "body": data["body"]}
        if module_id is None:
            _fields(data, ("kind", "moduleId", "title", "body", "expectedRef"), ("expectedProjectRequirementRef",))
            basis = (self._check_head(REQUIREMENT, BASIS_ID, data["expectedProjectRequirementRef"])
                     if "expectedProjectRequirementRef" in data else self._current(REQUIREMENT, BASIS_ID))
            payload["projectRequirementRef"] = _exact(*basis[:2]) if basis else None
        else:
            if "expectedProjectRequirementRef" in data:
                _invalid("a module document uses the project requirement fixed by its business module")
            if data.get("expectedModuleRef") is None:
                _invalid("a module document needs its current exact business module reference")
            module = self._check_head(MODULE, module_id, data.get("expectedModuleRef"))
            display = self._current(PRESENTATION, module_id)
            if module is None or display is None or display[1]["payload"].get("archived"):
                _invalid("a project document requires an active business module")
            payload.update({"moduleRef": _exact(*module[:2]),
                            "projectRequirementRef": module[1]["payload"].get("requirementRef")})
            previous = current[1]["payload"] if current else {}
            if previous.get("projectRequirementRef") != payload["projectRequirementRef"]:
                previous = {}
            architecture = self._document_basis(
                data, previous, "expectedProjectArchitectureRef", "projectArchitectureRef", None)
            if kind == "requirement":
                module_architecture = self._document_basis(
                    data, previous, "expectedModuleArchitectureRef", "moduleArchitectureRef", module_id)
                module_architecture = self._compatible_architecture(
                    module_architecture, payload["projectRequirementRef"], "expectedModuleArchitectureRef" in data,
                    module_ref=payload["moduleRef"])
                payload["moduleArchitectureRef"] = _exact(*module_architecture) if module_architecture else None
                if module_architecture:
                    inherited = module_architecture[1]["payload"].get("projectArchitectureRef")
                    project_pin = _exact(*architecture) if architecture else None
                    if "expectedProjectArchitectureRef" in data and project_pin != inherited:
                        raise KernelError(stale_revision("the module architecture uses a different project architecture"))
                    architecture = self._document_at(inherited)
            elif "expectedModuleArchitectureRef" in data or "moduleArchitectureRef" in data:
                _invalid("module architecture cannot use itself as a basis")
            architecture = self._compatible_architecture(
                architecture, payload["projectRequirementRef"], "expectedProjectArchitectureRef" in data)
            payload["projectArchitectureRef"] = _exact(*architecture) if architecture else None
        return [self._save(handles, DOCUMENT, object_id, payload, current)]

    def _document_basis(self, data, previous, expected, field, module_id):
        object_id = document_id("architecture", module_id)
        if expected in data:
            architecture = self._check_head(DOCUMENT, object_id, data[expected])
            if field in data:
                selected = self._document_at(data[field])
                if selected and selected[0].object_id != object_id:
                    raise KernelError(scope_mismatch("the selected architecture is outside this document slot"))
                return selected
        elif field in data:
            _invalid("selecting a document basis requires its current head reference")
        elif field in previous:
            return self._document_at(previous[field])
        else:
            architecture = self._current(DOCUMENT, object_id)
        return architecture[:2] if architecture else None

    def _document_at(self, pin):
        if pin is None:
            return None
        if not isinstance(pin, dict) or set(pin) != _REFERENCE_FIELDS:
            _invalid("expected an exact project document reference")
        ref = ObjectRef.from_dict(pin)
        if ref.project_id != self.store.project_id or ref.object_type != DOCUMENT:
            raise KernelError(scope_mismatch("the document basis is outside the current project"))
        row = self.store.get_revision(ref)
        if row is None or row["digest"] != pin["digest"]:
            raise KernelError(required_fact_unknown("a previously published document basis is unavailable"))
        return ref, row

    @staticmethod
    def _compatible_architecture(architecture, requirement_ref, explicit, *, module_ref=None):
        if architecture is None:
            return None
        body = architecture[1]["payload"]
        if body.get("projectRequirementRef") == requirement_ref and body.get("moduleRef") == module_ref:
            return architecture
        if explicit:
            raise KernelError(stale_revision("the architecture uses a different project or module basis"))
        return None

    def _rebase_module(self, handles, data):
        _fields(data, ("moduleRef", "projectRequirementRef", "reason"))
        pin = data["moduleRef"]
        if not isinstance(pin, dict) or pin.get("object_type") != MODULE or not isinstance(pin.get("object_id"), str):
            _invalid("the new requirement basis needs an exact business module reference")
        module_id = pin["object_id"]
        current = self._check_head(MODULE, module_id, pin)
        basis = self._check_head(REQUIREMENT, BASIS_ID, data["projectRequirementRef"])
        display = self._current(PRESENTATION, module_id)
        if basis is None or display is None or display[1]["payload"].get("archived"):
            _invalid("the new basis requires an active module and a published project requirement")
        payload = current[1]["payload"]
        previous_basis = payload.get("requirementRef")
        if previous_basis == data["projectRequirementRef"]:
            _invalid("the selected module already uses the project requirement")
        reason = _text(data["reason"], 1600)
        revised = self._save(handles, MODULE, module_id,
                             {**payload, "requirementRef": data["projectRequirementRef"]}, current)
        decision_id = "impact-" + sha256_digest([pin, data["projectRequirementRef"]])
        decision = self._current(IMPACT_DECISION, decision_id)
        body = {"targetRef": pin, "basisRef": data["projectRequirementRef"], "previousBasisRef": previous_basis,
                "disposition": "rebase-module", "reason": reason,
                "revisedModuleRef": _exact(revised, self.store.get_revision(revised))}
        return [revised, self._save(handles, IMPACT_DECISION, decision_id, body, decision)]

    def _write_module(self, handles, module_id, data, requirement_ref, position=0, *, assignment=None):
        module = self._check_head(MODULE, module_id, data.get("expectedRef"))
        display = self._check_head(PRESENTATION, module_id, data.get("expectedPresentationRef"))
        if "id" in data and (module is None or display is None):
            _invalid("editing a business module requires its current versions")
        prior_display = display[1]["payload"] if display else {}
        prior_semantic = module[1]["payload"] if module else {}
        parent = data.get("parentId", prior_display.get("parentId"))
        deps = _texts(data.get("dependencies", prior_semantic.get("dependencies", [])), 20, 96)
        if (parent is not None and (not isinstance(parent, str) or not _KEY.fullmatch(parent)
                                   or self._current(MODULE, parent) is None)):
            _invalid("parent module is outside the current project")
        if len(set(deps)) != len(deps) or module_id in deps or any(
            not _KEY.fullmatch(value) or self._current(MODULE, value) is None for value in deps
        ):
            _invalid("dependency is duplicate, self-referencing or outside the project")
        semantic = {"responsibility": _text(data["responsibility"], 2400), "dependencies": deps}
        if "portableSource" in prior_semantic:
            semantic["portableSource"] = prior_semantic["portableSource"]
        semantic["requirementRef"] = (prior_semantic["requirementRef"]
                                      if all(prior_semantic.get(key) == value for key, value in semantic.items())
                                      else requirement_ref)
        if assignment is not None:
            semantic["criterionAssignment"] = assignment
        elif "criterionAssignment" in prior_semantic:
            semantic["criterionAssignment"] = prior_semantic["criterionAssignment"]
        archived = data.get("archived", prior_display.get("archived", False))
        if type(archived) is not bool:
            _invalid("invalid module archiving state")
        presentation = {"name": _text(data["name"], 160), "parentId": parent, "archived": archived}
        if display is None:
            presentation["order"] = [handles.records.commit_seq, position]
        elif "order" in prior_display:
            presentation["order"] = prior_display["order"]
        return [self._save(handles, MODULE, module_id, semantic, module),
                self._save(handles, PRESENTATION, module_id, presentation, display)]

    def _check_module_graphs(self, module_ids):
        for module_id in module_ids:
            seen = set()
            while module_id is not None:
                if module_id in seen:
                    _invalid("business module hierarchy contains a cycle")
                seen.add(module_id)
                display = self._current(PRESENTATION, module_id)
                module_id = display[1]["payload"]["parentId"] if display else None

        def dependencies(candidate):
            module = self._current(MODULE, candidate)
            return module[1]["payload"]["dependencies"]

        _check_dependency_cycles(module_ids, dependencies)

    def _create_work(self, handles, data, *, predecessor=None):
        _fields(data, ("goal", "moduleId"), ("title", "expectedBasisRef"))
        goal = _text(data["goal"], 2000)
        module_id = data["moduleId"]
        if module_id is not None and (not isinstance(module_id, str) or not _KEY.fullmatch(module_id)):
            _invalid("work module is outside the current project")
        module = self._current(MODULE, module_id) if module_id is not None else None
        display = self._current(PRESENTATION, module_id) if module_id is not None else None
        if module_id is not None:
            if module is None or display is None or display[1]["payload"].get("archived"):
                _invalid("new work requires an active module in the current project")
        if "expectedBasisRef" in data:
            basis = self._check_head(REQUIREMENT, _BASIS, data["expectedBasisRef"])
        else:
            basis = self._current(REQUIREMENT, _BASIS)
        work_id = _id("work")
        basis_ref = _exact(*basis[:2]) if basis else None
        payload = {"title": _text(data.get("title", goal.splitlines()[0][:160]), 160), "goal": goal,
                   "moduleId": module_id, "disposition": "open",
                   "basisRef": basis_ref, "moduleRef": _exact(*module[:2]) if module else None,
                   "modulePresentationRef": _exact(*display[:2]) if display else None,
                   "documentRefs": self._work_document_refs(module, basis_ref, inherit_module_basis=predecessor is None)}
        if predecessor is not None:
            payload["continuedFrom"] = {"workRef": predecessor}
            return [self._save(handles, WORK, work_id, payload)]
        intent = self._save(handles, SEND_INTENT, work_id,
                            {"workId": work_id, "sessionId": self.scope.session_id, "moduleId": module_id,
                             "basisRef": basis_ref, "goal": goal, "state": "native-send-required"})
        payload.update(sessionId=self.scope.session_id, sendIntentRef=_exact(intent, self.store.get_revision(intent)))
        return [self._save(handles, WORK, work_id, payload), intent]

    def _continue_work(self, handles, data):
        _fields(data, ("workRef", "targetModuleRef", "targetPresentationRef", "expectedBasisRef"))
        source, source_row, _ = self._work(data)
        module_pin = self._patch_pin(data["targetModuleRef"], MODULE)
        module_id = module_pin["object_id"]
        display_pin = self._patch_pin(data["targetPresentationRef"], PRESENTATION, module_id)
        self._check_head(MODULE, module_id, module_pin)
        display = self._check_head(PRESENTATION, module_id, display_pin)
        if source_row["payload"].get("moduleId") == module_id or self._patch_archived(display[1]["payload"], module_id):
            _invalid("work continuation requires a different active target module")
        self._check_head(REQUIREMENT, _BASIS, data["expectedBasisRef"])
        existing = self._current(WORK_CONTINUATION, source.object_id)
        if existing:
            record = existing[1]["payload"]
            if all(record.get(field) == value for field, value in data.items()):
                return [ObjectRef.from_dict(record["successorRef"]), existing[0]]
            raise KernelError(stale_revision("this work already has a recorded successor"))
        work = source_row["payload"]
        goal = work.get("goal")
        if not isinstance(goal, str) or not goal.strip():
            raise KernelError(required_fact_unknown("the recorded source work goal is unavailable"))
        new_work = {"moduleId": module_id, "goal": goal, "expectedBasisRef": data["expectedBasisRef"]}
        if work.get("title"):
            new_work["title"] = work["title"]
        successor, = self._create_work(handles, new_work, predecessor=data["workRef"])
        link = self._save(handles, WORK_CONTINUATION, source.object_id,
                          {**data, "successorRef": _exact(successor, self.store.get_revision(successor))})
        return [successor, link]

    def _work_document_refs(self, module, basis_ref, *, inherit_module_basis=True):
        requirement_ref = module[1]["payload"].get("requirementRef") if module and inherit_module_basis else basis_ref
        module_ref = _exact(*module[:2]) if module else None

        def current_pin(kind, module_id):
            entry = self._current(DOCUMENT, document_id(kind, module_id))
            if entry:
                body = entry[1]["payload"]
                if (body.get("projectRequirementRef") == requirement_ref
                        and body.get("moduleRef") == (module_ref if module_id is not None else None)):
                    return _exact(*entry[:2]), body
            return None, {}

        project_architecture_ref, _ = current_pin("architecture", None)
        module_architecture_ref, module_requirement_ref = None, None
        if module:
            module_id = module[0].object_id
            module_requirement_ref, requirement = current_pin("requirement", module_id)
            module_architecture_ref, architecture = current_pin("architecture", module_id)
            if module_requirement_ref:
                project_architecture_ref = requirement.get("projectArchitectureRef")
                module_architecture_ref = requirement.get("moduleArchitectureRef")
            elif module_architecture_ref:
                project_architecture_ref = architecture.get("projectArchitectureRef")
        return {"projectRequirementRef": requirement_ref, "projectArchitectureRef": project_architecture_ref,
                "moduleArchitectureRef": module_architecture_ref, "moduleRequirementRef": module_requirement_ref}

    def _work(self, data):
        pin = data["workRef"]
        if not isinstance(pin, dict) or not isinstance(pin.get("object_id"), str) or pin.get("object_type") != WORK:
            _invalid("an exact work item is required")
        current = self._check_head(WORK, pin["object_id"], pin)
        if current[1]["payload"]["disposition"] != "open":
            _invalid("this work item is no longer open")
        return current

    def _formal_binding(self, work_id):
        binding = self._current(FORMAL_BINDING, work_id)
        if binding is None:
            return None, None
        task_id = binding[1]["payload"]["taskRef"]["object_id"]
        task = self._current("task", task_id)
        if task is None:
            raise KernelError(required_fact_unknown("the existing formal work binding cannot be read"))
        return binding, task

    def _prepare_formal_work(self, handles, data):
        _fields(data, ("workRef",))
        require_scope(self.store, self.scope, "design.write")
        work, row, _ = self._work(data)
        _, previous_task = self._formal_binding(work.object_id)
        if previous_task and not closed_is_terminal(previous_task[1]["payload"].get("phase")):
            raise KernelError(stale_revision("this work already has an active formal task"))
        prepared = self._current(FORMAL_PREPARATION, work.object_id)
        return [self._save(handles, FORMAL_PREPARATION, work.object_id, {
            "workRef": _exact(work, row), "basisRef": row["payload"].get("basisRef"), "state": "ready",
        }, prepared)]

    def _formal_preparation(self, work_ref, pin):
        if pin is None:
            _invalid("use the exact saved preparation")
        current = self._check_head(FORMAL_PREPARATION, work_ref["object_id"], pin)
        body = current[1]["payload"]
        if body["state"] != "ready" or body["workRef"] != work_ref:
            raise KernelError(stale_revision("work preparation is no longer current"))
        return current

    def _discard_formal_preparation(self, handles, data):
        _fields(data, ("workRef", "preparationRef"))
        work, _, _ = self._work(data)
        prep = self._formal_preparation(data["workRef"], data["preparationRef"])
        return [self._save(handles, FORMAL_PREPARATION, work.object_id,
                           {**prep[1]["payload"], "state": "discarded"}, prep)]

    def _create_formal_root(self, handles, data, context):
        _fields(data, ("workRef", "preparationRef"))
        require_scope(self.store, self.scope, "design.write")
        work, row, _ = self._work(data)
        prep = self._formal_preparation(data["workRef"], data["preparationRef"])
        binding, previous_task = self._formal_binding(work.object_id)
        if previous_task and not closed_is_terminal(previous_task[1]["payload"].get("phase")):
            raise KernelError(stale_revision("this work already has an active formal task"))
        body = row["payload"]
        DesignService(self.store).run_op("task.create", handles, context, {
            "title": body["title"], "goal": body["goal"], "requirement_refs": [], "mode": self.scope.mode,
        })
        task = handles.outcome.object_refs[0]
        link = self._save(handles, FORMAL_BINDING, work.object_id, {
            "workRef": _exact(work, row), "basisRef": body.get("basisRef"), "taskRef": _exact(task, self.store.get_revision(task)),
        }, binding)
        consumed = self._save(handles, FORMAL_PREPARATION, work.object_id,
                              {**prep[1]["payload"], "state": "bound", "bindingRef": link.to_dict()}, prep)
        return [task, link, consumed]

    def _attach_source(self, handles, data, source):
        _fields(data, ("workRef", "sourceSession", "endSeq"), ("shareRequest", "requiresRevision"))
        work, _, _ = self._work(data)
        if not isinstance(source, dict) or source.get("sessionId") != data["sourceSession"] or source.get("endSeq") != data["endSeq"]:
            _invalid("a verified host source is required")
        start = source.get("request", {}).get("seq")
        end = source["endSeq"]
        if type(start) is not int or type(end) is not int or not 0 <= start <= end:
            _invalid("invalid host source range")
        # Keep the opaque range and authorized file locators. The message text stays with the host.
        artifacts = [{"path": item["path"], "seq": item["seq"], "kind": item["kind"]}
                     for item in source.get("artifacts", [])]
        body = {"workId": work.object_id, "sessionId": source["sessionId"], "startSeq": start,
                "endSeq": end, "title": "已关联的会话片段", "hostState": source["hostState"],
                "artifacts": artifacts, "filesTruncated": source.get("filesTruncated", False),
                "textSeq": source.get("textSeq"), "textDigest": source.get("textDigest")}
        source_id = "src-" + sha256_digest([work.object_id, source["sessionId"], end])
        previous = self._current(SOURCE, source_id)
        prior = dict(previous[1]["payload"]) if previous else None
        grant = prior.pop("sharedRequestDigest", None) if prior else None
        correction = prior.pop("requiresRevision", False) if prior else False
        if prior is not None and prior != body:
            raise KernelError(stale_revision("host source changed after it was attached"))
        if "requiresRevision" in data and (data["requiresRevision"] is not True or data.get("shareRequest") is not True):
            _invalid("a required revision must be an explicitly shared correction")
        if "shareRequest" in data:
            if data["shareRequest"] is not True or self.scope.session_id != data["sourceSession"]:
                raise KernelError(permission_denied("only the source session can share its own user request"))
            verified = source["request"].get("digest")
            if not isinstance(verified, str) or not _PIN_DIGEST.fullmatch(verified):
                _invalid("the host must verify the exact user request")
            if grant and grant != verified:
                raise KernelError(stale_revision("the previously shared request has changed"))
            grant = verified
        if grant:
            body["sharedRequestDigest"] = grant
        if correction or data.get("requiresRevision"):
            body["requiresRevision"] = True
        return [self._save(handles, SOURCE, source_id, body, previous)]

    def _reserve_native(self, handles, data):
        _fields(data, ("workRef", "clientIntentId"))
        intent_id = self._native_intent_id(data)
        current = self._current(NATIVE_INTENT, intent_id)
        reserve = {"clientIntentId": intent_id, "workRef": data["workRef"],
                   "principalId": self.scope.principal_id, "operatorSessionId": self.scope.session_id}
        if current is not None:
            original = current[1]["payload"]
            if any(original.get(field) != value for field, value in reserve.items()):
                raise KernelError(idempotency_conflict("original work conversation intent input changed"))
            return [current[0]]
        work, _, _ = self._work(data)
        self._check_native_capacity(work.object_id)
        return [self._save(handles, NATIVE_INTENT, intent_id, {
            **reserve, "workId": work.object_id, "phase": "reserved", "sessionId": None, "bindingRef": None,
        })]

    def _native_intent_id(self, data):
        if not self.scope.session_id:
            raise KernelError(permission_denied("authenticated Workbench session is required"))
        intent_id = data["clientIntentId"]
        if not isinstance(intent_id, str) or not _KEY.fullmatch(intent_id):
            _invalid("invalid work conversation intent id")
        return intent_id

    def _native_intent(self, data):
        intent_id = self._native_intent_id(data)
        current = self._current(NATIVE_INTENT, intent_id)
        if current is None:
            raise KernelError(reference_not_found("work conversation intent is unavailable"))
        body = current[1]["payload"]
        if (body["principalId"], body["operatorSessionId"]) != (self.scope.principal_id, self.scope.session_id):
            raise KernelError(reference_not_found("work conversation intent is unavailable"))
        if data["workRef"] != body["workRef"]:
            raise KernelError(idempotency_conflict("original work conversation intent input changed"))
        pin = data["expectedIntentRef"]
        if (not isinstance(pin, dict) or set(pin) != _REFERENCE_FIELDS
                or not isinstance(pin["digest"], str) or not re.fullmatch("[0-9a-f]{64}", pin["digest"])):
            _invalid("expected an exact work conversation intent reference")
        if pin != _exact(*current[:2]):
            raise KernelError(stale_revision("work conversation intent head changed"))
        return current

    def _advance_native(self, handles, current, phase, **fields):
        return self._save(handles, NATIVE_INTENT, current[0].object_id,
                          {**current[1]["payload"], **fields, "phase": phase}, current)

    def _claim_native(self, handles, data):
        _fields(data, ("workRef", "clientIntentId", "expectedIntentRef"))
        current = self._native_intent(data)
        if current[1]["payload"]["phase"] != "reserved":
            raise KernelError(stale_revision("work conversation intent has already been resolved or dispatched"))
        self._work(data)
        return [self._advance_native(handles, current, "dispatched")]

    def _cancel_native(self, handles, data):
        _fields(data, ("workRef", "clientIntentId", "expectedIntentRef"))
        current = self._native_intent(data)
        if current[1]["payload"]["phase"] != "reserved":
            raise KernelError(stale_revision("only an undispatched work conversation can be cancelled"))
        return [self._advance_native(handles, current, "cancelled")]

    def _record_native(self, handles, data):
        _fields(data, ("workRef", "clientIntentId", "expectedIntentRef", "sessionId"))
        current = self._native_intent(data)
        body = current[1]["payload"]
        session_id = data["sessionId"]
        if session_id is not None and (not isinstance(session_id, str) or not _SESSION.fullmatch(session_id)):
            _invalid("invalid native conversation id")
        if body["phase"] in {"native_known", "bound"} and body["sessionId"] == session_id:
            return [current[0]]
        if body["phase"] not in {"dispatched", "unknown"}:
            raise KernelError(stale_revision("native result no longer matches the conversation intent"))
        phase = "unknown" if session_id is None else "native_known"
        return [self._advance_native(handles, current, phase, sessionId=session_id)]

    def _active_native_reservations(self, work_id):
        return self.store.conn.execute(
            "SELECT COUNT(*) FROM entity_head h JOIN revision r USING (project_id,type,object_id,revision_id)"
            " WHERE h.project_id=? AND h.type IN (?,?) AND h.pointer_name='current'"
            " AND json_extract(r.payload_json,'$.workId')=?"
            " AND json_extract(r.payload_json,'$.phase') IN ('reserved','dispatched','unknown','native_known')",
            (self.store.project_id, NATIVE_INTENT, MODULE_CONVERSATION_INTENT, work_id),
        ).fetchone()[0]

    def _check_native_capacity(self, work_id):
        if len(self.work_native_sessions(work_id)) + self._active_native_reservations(work_id) >= _NATIVE_SESSION_LIMIT:
            error = invalid_input("too many native conversations are linked or reserved for this work arrangement")
            raise KernelError(replace(error, safe_details=(SafeDetail("work_session_limit", str(_NATIVE_SESSION_LIMIT)),)))

    def _bind_work_conversation(self, handles, data, source, *, reserved=False):
        _fields(data, ("workRef", "sessionId"), ("clientIntentId", "expectedIntentRef"))
        work, row, _ = self._work(data)
        session_id = data["sessionId"]
        expected_source = {"sessionId": session_id}
        intent = None
        if "clientIntentId" in data or "expectedIntentRef" in data:
            _fields(data, ("workRef", "sessionId", "clientIntentId", "expectedIntentRef"))
            intent = self._native_intent(data)
            body = intent[1]["payload"]
            if body["phase"] not in {"native_known", "bound"} or body["sessionId"] != session_id:
                raise KernelError(stale_revision("native conversation does not match the recorded intent"))
            expected_source["clientIntentId"] = data["clientIntentId"]
        if not isinstance(session_id, str) or not _SESSION.fullmatch(session_id) or source != expected_source:
            _invalid("an authorized native project conversation is required")
        binding = self._current(NATIVE_BINDING, session_id)
        if binding:
            existing = binding[1]["payload"]
            if existing["workId"] != work.object_id:
                raise KernelError(stale_revision("the native conversation belongs to a different work arrangement"))
            binding_ref = binding[0]
            if intent:
                if existing.get("clientIntentId") not in (None, data["clientIntentId"]):
                    raise KernelError(stale_revision("the native conversation already has another binding"))
                binding_ref = self._save(handles, NATIVE_BINDING, session_id, {**existing, **expected_source}, binding)
        else:
            if intent is None and not reserved:
                self._check_native_capacity(work.object_id)
            elif intent is not None and intent[1]["payload"]["phase"] == "bound":
                raise KernelError(required_fact_unknown("the original native conversation binding is unavailable"))
            binding_ref = self._save(handles, NATIVE_BINDING, session_id, {
                **expected_source, "workId": work.object_id, "workRef": _exact(work, row),
            })
        if intent is None:
            return [binding_ref]
        bound = self._advance_native(handles, intent, "bound",
                                     bindingRef=_exact(binding_ref, self.store.get_revision(binding_ref)))
        return [binding_ref, bound]

    def _bound_native_work(self):
        if not self.scope.session_id:
            return None
        binding = self._current(NATIVE_BINDING, self.scope.session_id)
        if binding is None:
            return None
        work_id = binding[1]["payload"]["workId"]
        current = self._current(WORK, work_id)
        if current is None or current[1]["payload"]["disposition"] != "open":
            return None
        return current

    def native_work_document_pin(self, slot):
        require_scope(self.store, self.scope, "project.read")
        if not isinstance(slot, str) or slot not in _WORK_DOCUMENT_SLOTS:
            _invalid("unknown fixed work document slot")
        current = self._bound_native_work()
        if current is None:
            return {"status": "missing", "reason": "no_bound_open_work"}
        work, row, _ = current
        payload = row["payload"]
        pins = payload.get("documentRefs")
        if pins is None:
            return {"status": "missing", "reason": "work_has_no_document_manifest"}
        pin = pins.get(_WORK_DOCUMENT_SLOTS[slot])
        if pin is None:
            return {"status": "missing", "reason": "slot_not_pinned"}
        expected_kind = REQUIREMENT
        expected_id = BASIS_ID
        if slot != "project-requirement":
            scope, kind = slot.split("-", 1)
            module_id = payload["moduleId"] if scope == "module" else None
            if scope == "module" and module_id is None:
                raise KernelError(scope_mismatch("the work has no module document scope"))
            expected_kind, expected_id = DOCUMENT, document_id(kind, module_id)
        if (pin.get("project_id"), pin.get("object_type"), pin.get("object_id")) != (
            self.store.project_id, expected_kind, expected_id,
        ):
            raise KernelError(scope_mismatch("the document is outside the fixed work slot"))
        return {"status": "available", "workId": work.object_id, "ref": pin, "asOf": row["commit_seq"]}

    def _shared_request_page(self, work_id, before):
        # Only exact requests deliberately shared by their source session are visible.
        # Source text stays in the host. One attach operation saves one source per commit.
        shared = self.store.conn.execute(
            "SELECT r.commit_seq,r.object_id,r.revision_id,json_extract(r.payload_json,'$.sessionId'), json_extract(r.payload_json,'$.startSeq'),"
            " json_extract(r.payload_json,'$.endSeq'), json_extract(r.payload_json,'$.sharedRequestDigest'),"
            " json_extract(r.payload_json,'$.requiresRevision')"
            " FROM entity_head h JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
            " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
            " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
            " AND json_extract(r.payload_json,'$.workId')=? AND json_type(r.payload_json,'$.sharedRequestDigest')='text'"
            " AND (? IS NULL OR r.commit_seq<?) ORDER BY r.commit_seq DESC LIMIT 5",
            (self.store.project_id, SOURCE, work_id, before, before),
        ).fetchall()
        return {"sharedRequests": [
            {"sessionId": session, "startSeq": start, "endSeq": end, "digest": digest,
             "sourceRef": ObjectRef(self.store.project_id, SOURCE, object_id, revision_id).to_dict(),
             "requiresRevision": bool(requires_revision)}
            for _, object_id, revision_id, session, start, end, digest, requires_revision in shared[:4]
        ], "nextRequestCursor": shared[3][0] if len(shared) > 4 else None}

    def native_work_context(self, *, before=None):
        require_scope(self.store, self.scope, "project.read")
        if before is not None and (type(before) is not int or not 0 < before <= 2**53 - 1):
            _invalid("invalid shared request cursor")
        current = self._bound_native_work()
        if current is None:
            return None
        page = self._shared_request_page(current[0].object_id, before)
        if before is not None:
            return {"id": current[0].object_id, **page}
        work = current[1]["payload"]
        module_basis = work.get("moduleId") is not None and "documentRefs" in work
        pin = work["documentRefs"].get("projectRequirementRef") if module_basis else work.get("basisRef")
        basis = None
        if pin:
            ref = ObjectRef.from_dict(pin)
            if (ref.project_id, ref.object_type, ref.object_id) == (self.store.project_id, REQUIREMENT, BASIS_ID):
                row = self.store.get_revision(ref, as_of_seq=current[1]["commit_seq"])
                if row and row["digest"] == pin["digest"]:
                    basis = row["payload"]
        module = self._module_work_basis(work, "moduleRef", MODULE, current[1]["commit_seq"])
        presentation = self._module_work_basis(work, "modulePresentationRef", PRESENTATION, current[1]["commit_seq"])
        context = {"id": current[0].object_id, "goal": work["goal"][:1500], "basisRef": pin,
                "basis": {"title": basis["title"], "goal": basis["goal"][:650], "scope": basis["scope"][:500],
                          "criteria": [item[:200] for item in basis["criteria"][:4]],
                          "nonGoals": [item[:140] for item in basis["nonGoals"][:4]]} if basis else None,
                "module": {"name": presentation["name"] if presentation else None,
                           "responsibility": module["responsibility"][:550]} if module else None}
        if page["sharedRequests"]:
            context.update(page)
        if module_basis:
            context["basisSource"] = "module-pinned-project-requirement"
        if "documentRefs" in work:
            slots = [slot for slot, field in _WORK_DOCUMENT_SLOTS.items() if work["documentRefs"].get(field)]
            if slots:
                context["documentSlots"] = slots
        return context

    def _module_work_basis(self, work, field, kind, as_of):
        pin = work.get(field)
        if pin:
            row = self.store.get_revision(ObjectRef.from_dict(pin))
            return row["payload"] if row and row["digest"] == pin["digest"] else None
        if field in work or not work.get("moduleId"):
            return None
        # Early work records lacked the module pin. Recover the head visible when the work was created.
        row = self.store.conn.execute(
            "SELECT revision_id FROM head_history WHERE project_id=? AND type=? AND object_id=?"
            " AND pointer_name='current' AND commit_seq<=? ORDER BY commit_seq DESC LIMIT 1",
            (self.store.project_id, kind, work["moduleId"], as_of),
        ).fetchone()
        if row:
            observed = self.store.get_revision(ObjectRef(self.store.project_id, kind, work["moduleId"], row[0]))
            return observed["payload"] if observed else None
        return None

    def work_native_sessions(self, work_id):
        rows = self.store.conn.execute(
            "SELECT r.object_id FROM entity_head h JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
            " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
            " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
            " AND json_extract(r.payload_json,'$.workId')=? ORDER BY r.object_id",
            (self.store.project_id, NATIVE_BINDING, work_id),
        ).fetchall()
        return [row[0] for row in rows]

    def _result_proof(self, proof, work):
        _fields(proof, ("targetKind", "targetId", "requirementRef", "observation", "conclusion"), ("architectureRef",))
        kind = proof["targetKind"]
        target_id = _text(proof["targetId"], 128)
        observation = _text(proof["observation"], 1600)
        conclusion = proof["conclusion"]
        if not isinstance(conclusion, str) or conclusion not in _PROOF_CONCLUSIONS:
            _invalid("unknown result review conclusion")
        pin = proof["requirementRef"]
        if not isinstance(pin, dict) or set(pin) != _REFERENCE_FIELDS:
            _invalid("an exact requirement reference is required")
        if pin["project_id"] != self.store.project_id:
            raise KernelError(scope_mismatch("the proof requirement belongs to another project"))
        fixed = (work.get("documentRefs") or {}).get("projectRequirementRef")
        if pin != fixed or (pin["object_type"], pin["object_id"]) != (REQUIREMENT, BASIS_ID):
            raise KernelError(stale_revision("the proof must use the fixed work requirement"))
        requirement = self.store.get_revision(ObjectRef.from_dict(pin))
        if requirement is None or requirement["digest"] != pin["digest"]:
            raise KernelError(required_fact_unknown("the fixed work requirement is unavailable"))
        result = {"targetKind": kind, "targetId": target_id, "requirementRef": pin,
                  "observation": observation, "conclusion": conclusion}
        if kind == "criterion" and "architectureRef" not in proof:
            result["targetLabel"] = _acceptance_title(requirement["payload"], target_id)
        elif kind == "object" and proof.get("architectureRef") is not None:
            architecture_pin = proof["architectureRef"]
            _, architecture, _ = self._check_head(DOCUMENT, document_id("architecture", None), architecture_pin)
            document = architecture["payload"]
            if document.get("projectRequirementRef") != pin:
                raise KernelError(stale_revision("the product architecture uses a different requirement revision"))
            result.update(architectureRef=architecture_pin, targetLabel=_product_title(document["body"], target_id))
        else:
            _invalid("choose a fixed acceptance item or a declared project product object")
        return result

    def _result_already_confirmed(self, work_id, source_ref, artifact_path):
        return self.store.conn.execute(
            "SELECT 1 FROM revision WHERE project_id=? AND type=?"
            " AND json_extract(payload_json,'$.workId')=?"
            " AND json_extract(payload_json,'$.sourceRef.object_id')=?"
            " AND json_extract(payload_json,'$.sourceRef.revision_id')=?"
            " AND json_extract(payload_json,'$.artifactPath') IS ? LIMIT 1",
            (self.store.project_id, OUTCOME, work_id, source_ref.object_id, source_ref.revision_id, artifact_path),
        ).fetchone() is not None

    def _confirm_result(self, handles, data):
        _fields(data, ("workRef", "sourceRef", "artifactPath"), ("note", "proof"))
        work, work_row, _ = self._work(data)
        pin = data["sourceRef"]
        if not isinstance(pin, dict) or not isinstance(pin.get("object_id"), str):
            _invalid("an exact result source is required")
        source_ref, source, _ = self._check_head(SOURCE, pin["object_id"], pin)
        body = source["payload"]
        if body["workId"] != work.object_id or body["hostState"] != "completed":
            _invalid("source is not a completed result of this work")
        path = data["artifactPath"]
        if path is not None and (not isinstance(path, str) or path not in {item["path"] for item in body["artifacts"]}):
            _invalid("artifact does not belong to the selected host source")
        if path is None and (type(body.get("textSeq")) is not int or not body.get("textDigest")):
            _invalid("no textual result is observable in the selected host source")
        if self._result_already_confirmed(work.object_id, source_ref, path):
            raise KernelError(stale_revision("this exact result has already been confirmed"))
        outcome = {"workId": work.object_id, "sourceRef": _exact(source_ref, source), "artifactPath": path,
                   "note": _text(data.get("note", ""), 1600, empty=True), "review": "user-confirmed",
                   "evidenceKind": "host-text-reference"}
        if "proof" in data:
            outcome.update(workRef=_exact(work, work_row), proof=self._result_proof(data["proof"], work_row["payload"]))
        if path is not None:
            content = self.read_artifact(self.root, path, max_bytes=_MAX_FILE_BYTES)
            outcome.update({"sha256": hashlib.sha256(content).hexdigest(), "sizeBytes": len(content),
                            "evidenceKind": "current-workspace-observation"})
        outcome["observedAt"] = datetime.now(timezone.utc).isoformat()
        return [self._save(handles, OUTCOME, _id("outcome"), outcome)]

    def _end_work(self, handles, data, source):
        _fields(data, ("workRef",), ("reason",))
        current = self._work(data)
        payload = current[1]["payload"]
        if self._active_native_reservations(current[0].object_id):
            raise KernelError(required_fact_unknown("a native conversation creation has not settled"))
        sessions = self.work_native_sessions(current[0].object_id)
        if sessions and (not isinstance(source, dict) or sorted(source) != sessions
                         or any(state != "settled" for state in source.values())):
            raise KernelError(required_fact_unknown("a bound native conversation has unresolved activity"))
        intent = self._current(SEND_INTENT, current[0].object_id)
        if intent and intent[1]["payload"]["state"] in {
            "requested", "accepted", "starting", "running", "cancel_pending", "unknown",
        }:
            raise KernelError(required_fact_unknown("the observed send intent has not settled"))
        _, task = self._formal_binding(current[0].object_id)
        if task and not closed_is_terminal(task[1]["payload"].get("phase")):
            raise KernelError(required_fact_unknown("the bound formal task is not closed"))
        return [self._save(handles, WORK, current[0].object_id,
                           {**payload, "disposition": "completed",
                            "endReason": _text(data.get("reason", ""), 1600, empty=True)}, current)]

    def _decide_impact(self, handles, data):
        _fields(data, ("targetRef", "basisRef", "expectedRef", "disposition", "reason"), ("fixedInputRef",))
        pin = data["targetRef"]
        if not isinstance(pin, dict) or pin.get("object_type") not in {MODULE, WORK} or not isinstance(pin.get("object_id"), str):
            _invalid("impact target needs an exact business module or work reference")
        basis = self._check_head(REQUIREMENT, _BASIS, data["basisRef"])
        target = self._check_head(pin["object_type"], pin["object_id"], pin)
        previous = target[1]["payload"].get("requirementRef" if pin["object_type"] == MODULE else "basisRef")
        coordinates = [pin, data["basisRef"]]
        if "fixedInputRef" in data:
            previous = (target[1]["payload"].get("documentRefs") or {}).get("projectRequirementRef")
            if pin["object_type"] != WORK or not previous or previous != data["fixedInputRef"]:
                _invalid("the reviewed requirement is not the work's pinned input")
            coordinates.append(previous)
        if basis is None or previous is None or previous == data["basisRef"]:
            _invalid("the selected record has no earlier requirement basis to reconcile")
        state = data["disposition"]
        if state not in ("continue-pinned", "needs-review", "prepare-recheck", "prepare-attempt"):
            _invalid("invalid impact disposition")
        object_id = "impact-" + sha256_digest(coordinates)
        current = self._check_head(IMPACT_DECISION, object_id, data["expectedRef"])
        body = {"targetRef": pin, "basisRef": data["basisRef"], "previousBasisRef": previous,
                "disposition": state, "reason": _text(data["reason"], 1600)}
        if "fixedInputRef" in data:
            body.update(basisSource="fixed-work-input", operatorSessionId=self.scope.session_id)
        return [self._save(handles, IMPACT_DECISION, object_id, body, current)]
