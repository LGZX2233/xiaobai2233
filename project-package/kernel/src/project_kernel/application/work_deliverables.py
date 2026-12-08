"""Pre-package assignments between the primary work module and a responsible module."""

from ..contracts.dto import ObjectRef
from ..contracts.errors import KernelError, permission_denied, reference_not_found
from ..data.store.privacy import (
    SEMANTIC_RECORD_TYPE,
    WORKBENCH_PRIVATE_TYPES,
    semantic_scope_visible,
)
from .project_workbench import MODULE, PRESENTATION, _exact, _fields, _id, _invalid, _text, _texts

DELIVERABLE = "work_deliverable"
DECISION = "work_deliverable_decision"
ASSIGN = "assign-work-deliverable"
UPDATE = "update-work-deliverable"


def _pinned(store, pin, kind=None):
    _fields(pin, ("project_id", "object_type", "object_id", "revision_id", "digest"))
    if pin["project_id"] != store.project_id or (kind and pin["object_type"] != kind):
        _invalid("deliverable reference belongs to another project or object type")
    try:
        row = store.get_revision(ObjectRef.from_dict(pin))
    except (ValueError, TypeError):
        _invalid("invalid deliverable reference")
    if row is None or row["digest"] != pin["digest"]:
        raise KernelError(reference_not_found("deliverable reference is unavailable"))
    return row["payload"]


def _pins(store, pins):
    if not isinstance(pins, list) or len(pins) > 32:
        _invalid("expected at most 32 exact references")
    for pin in pins:
        body = _pinned(store, pin)
        if pin["object_type"] in WORKBENCH_PRIVATE_TYPES or (
            pin["object_type"] == SEMANTIC_RECORD_TYPE
            and (not semantic_scope_visible(body, None) or body.get("status") != "published")
        ):
            raise KernelError(reference_not_found("shareable deliverable source is unavailable"))
    return pins


def _recipient(store, conversation, module_id):
    if conversation is not None:
        body = _pinned(store, conversation, "module_conversation")
        if body["moduleRef"]["object_id"] != module_id:
            _invalid("recipient conversation belongs to another module")
    return conversation


def assign(service, handles, data):
    from .module_collaboration import active_term

    _fields(data, ("workRef", "responsibleModuleRef", "title", "conditions"),
            ("inputRefs", "dependencies", "recipientConversationRef"))
    work = service._work(data)[1]["payload"]
    primary, target = work.get("moduleRef"), data["responsibleModuleRef"]
    if not primary:
        _invalid("deliverables require a work with a primary module")
    author = active_term(service.store, service.scope, primary["object_id"])
    _pinned(service.store, target, MODULE)
    target_id = target["object_id"]
    service._check_head(MODULE, target_id, target)
    display = service._current(PRESENTATION, target_id)
    if not display or display[1]["payload"].get("archived"):
        _invalid("responsible module must be active")
    conditions = _texts(data["conditions"], 24, 1000)
    if not conditions:
        _invalid("an assignment requires acceptance conditions")
    dependencies = _pins(service.store, data.get("dependencies", []))
    for dep in dependencies:
        prior = _pinned(service.store, dep, DELIVERABLE)
        if prior["workRef"]["object_id"] != data["workRef"]["object_id"]:
            _invalid("prerequisite deliverable belongs to another work")
    conversation = _recipient(service.store, data.get("recipientConversationRef"), target_id)
    body = {"title": _text(data["title"], 240), "conditions": conditions, "workRef": data["workRef"],
            "primaryModuleRef": primary, "responsibleModuleRef": target, "assignedBy": author,
            "actorRef": None, "recipientConversationRef": conversation,
            "inputRefs": _pins(service.store, data.get("inputRefs", [])), "dependencies": dependencies,
            "state": "assigned", "reason": None, "evidenceRefs": [], "decisionRef": None}
    return [service._save(handles, DELIVERABLE, _id("deliverable"), body)]


def update(service, handles, data):
    from .module_collaboration import active_term

    _fields(data, ("workRef", "expectedRef", "state", "reason"),
            ("evidenceRefs", "conditions", "title", "recipientConversationRef"))
    work = service._work(data)[0]
    pin = data["expectedRef"]
    _pinned(service.store, pin, DELIVERABLE)
    current = service._check_head(DELIVERABLE, pin["object_id"], pin)
    body = current[1]["payload"]
    if body["workRef"]["object_id"] != work.object_id:
        _invalid("assignment belongs to another work")
    target = data["state"]
    reason = _text(data["reason"], 1600)
    if target == "assigned":
        author = active_term(service.store, service.scope, body["primaryModuleRef"]["object_id"])
        conditions = _texts(data.get("conditions", body["conditions"]), 24, 1000)
        title = _text(data.get("title", body["title"]), 240)
        recipient = _recipient(service.store, data.get("recipientConversationRef", body["recipientConversationRef"]),
                               body["responsibleModuleRef"]["object_id"])
        if "evidenceRefs" in data or not conditions:
            _invalid("revised assignment terms require renewed acceptance")
        if (body["state"] == "assigned" and conditions == body["conditions"]
                and title == body["title"] and recipient == body["recipientConversationRef"]):
            _invalid("assignment terms did not change")
        revised = {**body, "conditions": conditions, "title": title, "state": "assigned",
                   "assignedBy": author, "actorRef": None, "evidenceRefs": [], "decisionRef": None,
                   "recipientConversationRef": recipient, "reason": reason}
        return [service._save(handles, DELIVERABLE, pin["object_id"], revised, current)]
    if any(field in data for field in ("conditions", "title", "recipientConversationRef")):
        _invalid("revised assignment terms require renewed acceptance")
    transitions = {"assigned": ("claimed", "returned"), "claimed": ("in-progress", "blocked", "submitted"),
                   "in-progress": ("blocked", "submitted"), "blocked": ("in-progress", "submitted"),
                   "submitted": ("accepted", "recheck"), "recheck": ("in-progress", "submitted")}
    if target not in transitions.get(body["state"], ()):
        _invalid("invalid deliverable transition")
    review = body["state"] == "submitted"
    module = body["primaryModuleRef" if review else "responsibleModuleRef"]["object_id"]
    actor = active_term(service.store, service.scope, module)
    if not review and body.get("recipientConversationRef"):
        recipient = _pinned(service.store, body["recipientConversationRef"], "module_conversation")
        if recipient["sessionId"] != service.scope.session_id:
            raise KernelError(permission_denied("assignment is addressed to a different conversation"))
    if not review and body["actorRef"] and body["actorRef"] != actor:
        raise KernelError(permission_denied("deliverable is claimed by a different member term"))
    evidence = _pins(service.store, data.get("evidenceRefs", body["evidenceRefs"]))
    if review and evidence != body["evidenceRefs"]:
        _invalid("review must evaluate the submitted evidence")
    if target == "submitted":
        if not evidence:
            _invalid("submission requires evidence")
        for dep in body["dependencies"]:
            if service._current(DELIVERABLE, dep["object_id"])[1]["payload"]["state"] != "accepted":
                _invalid("a prerequisite deliverable is awaiting acceptance")
    decision = None
    if review:
        decision = service._save(handles, DECISION, _id("decision"),
                                 {"deliverableRef": pin, "workRef": data["workRef"], "actorRef": actor,
                                  "outcome": target, "reason": reason, "evidenceRefs": evidence})
    revised = {**body, "state": target, "reason": reason,
               "actorRef": body["actorRef"] if review else actor, "evidenceRefs": evidence,
               "decisionRef": _exact(decision, service.store.get_revision(decision)) if decision else None}
    result = service._save(handles, DELIVERABLE, pin["object_id"], revised, current)
    return [result, decision] if review else [result]
