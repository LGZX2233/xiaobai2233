"""Durable module membership, conversations and addressed handoffs."""

from __future__ import annotations

import re

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import (
    KernelError,
    idempotency_conflict,
    permission_denied,
    reference_not_found,
    required_fact_unknown,
    scope_mismatch,
    stale_revision,
)
from ..data.store.privacy import SEMANTIC_RECORD_TYPE, semantic_scope_visible
from ..data.store.uow import UnitOfWork
from .project_workbench import (
    _KEY,
    _NATIVE_SESSION_LIMIT,
    _SESSION,
    CAPABILITY,
    DOCUMENT,
    MODULE,
    MODULE_CONVERSATION_INTENT,
    NATIVE_BINDING,
    PRESENTATION,
    REQUIREMENT,
    WORK,
    ProjectWorkbenchService,
    _exact,
    _fields,
    _invalid,
    _text,
    _texts,
)
from .security import require_scope

MEMBER_TERM = "module_member_term"
CONVERSATION = "module_conversation"
CONVERSATION_INTENT = MODULE_CONVERSATION_INTENT
PACKET = "conversation_context_packet"
QUESTION = "conversation_question"
DISPATCH = "conversation_dispatch_intent"

GRANT_MEMBER = "grant-module-member"
END_MEMBER = "end-module-member"
PREPARE = "prepare-module-conversation"
CLAIM_CREATE = "claim-module-conversation"
CANCEL_CREATE = "cancel-module-conversation"
LINK = "link-module-conversation"
SHARE = "share-context-packet"
RETRACT_PACKET = "retract-context-packet"
ASK = "ask-conversation-question"
CLAIM = "claim-conversation-question"
REPLY = "reply-conversation-question"
CLOSE = "close-conversation-question"
RETRACT = "retract-conversation-question"
CORRECT = "correct-conversation-question"

MEMBERSHIP_ACTIONS = frozenset({GRANT_MEMBER, END_MEMBER})
CREATION_ACTIONS = frozenset({PREPARE, CLAIM_CREATE, CANCEL_CREATE, LINK})
QUESTION_UPDATES = frozenset({CLAIM, REPLY, CLOSE, RETRACT, CORRECT})
ACTIONS = MEMBERSHIP_ACTIONS | CREATION_ACTIONS | QUESTION_UPDATES | {SHARE, RETRACT_PACKET, ASK}
_DIGEST = re.compile(r"[0-9a-f]{64}\Z")
_BASIS_TYPES = {REQUIREMENT, DOCUMENT, MODULE, PRESENTATION, WORK, SEMANTIC_RECORD_TYPE}


def operation_target(action):
    """The stable pin used by WorkbenchOperations for recovery registration."""
    if action in {GRANT_MEMBER, END_MEMBER, *CREATION_ACTIONS}:
        return "moduleRef", MODULE
    if action in {SHARE, ASK}:
        return "senderConversationRef", CONVERSATION
    if action == RETRACT_PACKET:
        return "expectedRef", PACKET
    return "expectedRef", QUESTION


def _term_id(module_id, principal_id, session_id):
    return "term-" + sha256_digest([module_id, principal_id, session_id])


def _current(store, kind, object_id):
    head = store.get_head(kind, object_id, "current")
    if head is None:
        return None
    ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
    return ref, store.get_revision(ref), str(head["head_version"])


def active_term(store, scope, module_id):
    """Resolve the actor's exact term from trusted scope, even for historical reads."""
    require_scope(store, scope)
    member = _current(store, MEMBER_TERM, _term_id(module_id, scope.principal_id, scope.session_id))
    if not scope.session_id or member is None or member[1]["payload"]["state"] != "active":
        raise KernelError(permission_denied("active module membership is required"))
    return _exact(*member[:2])


class ModuleCollaborationService:
    def __init__(self, store, scope):
        require_scope(store, scope, CAPABILITY)
        if not scope.session_id:
            raise KernelError(permission_denied("authenticated session is required"))
        self.store = store
        self.scope = scope

    def execute(self, action, operation_key, data, *, source=None):
        writers = {
            GRANT_MEMBER: self._grant_member, END_MEMBER: self._end_member,
            PREPARE: self._prepare, CLAIM_CREATE: self._claim_create, CANCEL_CREATE: self._cancel_create, LINK: self._link,
            SHARE: self._share, RETRACT_PACKET: self._retract_packet,
            ASK: self._ask, CLAIM: self._claim, REPLY: self._reply, CLOSE: self._close,
            RETRACT: self._retract, CORRECT: self._correct,
        }
        if action not in writers or not isinstance(operation_key, str) or not _KEY.fullmatch(operation_key):
            _invalid("invalid module collaboration action or operation key")
        if action in MEMBERSHIP_ACTIONS:
            require_scope(self.store, self.scope, "project.admin")
        key = f"wb-{operation_key}"
        context = CommandContext(self.scope, key, key, sha256_digest({
            "action": action, "input": data, "sessionId": self.scope.session_id,
        }))

        def write(handles):
            refs = writers[action](handles, data, source) if action in {LINK, SHARE} else writers[action](handles, data)
            handles.outcome.object_refs = tuple(refs)
            handles.audit(f"workbench.{action}", {"actorSessionId": self.scope.session_id},
                          object_refs=[ref.to_dict() for ref in refs])

        unit = UnitOfWork(self.store, context, f"workbench.{action}")
        receipt = unit.execute(write).to_dict()
        if action == CLAIM_CREATE and unit.did_commit and receipt["status"] == "committed":
            receipt["dispatchGranted"] = True
        return receipt

    def _exact_record(self, pin, *kinds):
        _fields(pin, ("project_id", "object_type", "object_id", "revision_id", "digest"))
        try:
            ref = ObjectRef.from_dict(pin)
        except (TypeError, ValueError):
            _invalid("invalid collaboration reference")
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("collaboration reference is outside the project"))
        if ref.object_type not in kinds or not isinstance(pin["digest"], str) or not _DIGEST.fullmatch(pin["digest"]):
            _invalid("invalid collaboration reference type or digest")
        row = self.store.get_revision(ref)
        if row is None or row["digest"] != pin["digest"]:
            raise KernelError(reference_not_found("exact collaboration reference is unavailable"))
        return ref, row

    def _head(self, pin, kind):
        ref, _ = self._exact_record(pin, kind)
        current = _current(self.store, kind, ref.object_id)
        if not current or _exact(*current[:2]) != pin:
            raise KernelError(stale_revision("collaboration head changed"))
        return current

    def _save(self, handles, kind, object_id, body, current=None):
        ref = handles.records.append_revision(
            kind, object_id, body, f"{kind}.v1", parent_ref=current[0] if current else None,
        )
        handles.records.publish_head(ref, "current", current[2] if current else "0")
        return ref

    def _pin(self, ref):
        return _exact(ref, self.store.get_revision(ref))

    def _module(self, pin):
        current = self._head(pin, MODULE)
        display = _current(self.store, PRESENTATION, current[0].object_id)
        if display is None or display[1]["payload"].get("archived"):
            raise KernelError(reference_not_found("active business module is unavailable"))
        return current[0].object_id

    def _basis(self, pin):
        ref, row = self._exact_record(pin, *_BASIS_TYPES)
        if ref.object_type == SEMANTIC_RECORD_TYPE and (
            not semantic_scope_visible(row["payload"], None) or row["payload"].get("status") != "published"
        ):
            raise KernelError(reference_not_found("shareable source record is unavailable"))
        return pin

    def _grant_member(self, handles, data):
        _fields(data, ("moduleRef", "principalId", "sessionId", "role", "basisRef", "expectedRef"))
        module_id = self._module(data["moduleRef"])
        principal, session = data["principalId"], data["sessionId"]
        if not all(isinstance(value, str) and _SESSION.fullmatch(value) for value in (principal, session)):
            _invalid("module membership requires valid actor and session identifiers")
        role = _text(data["role"], 80)
        basis = self._basis(data["basisRef"])
        object_id = _term_id(module_id, principal, session)
        current = _current(self.store, MEMBER_TERM, object_id)
        if (None if current is None else _exact(*current[:2])) != data["expectedRef"]:
            raise KernelError(stale_revision("module membership term changed"))
        if current is not None and current[1]["payload"]["state"] == "active":
            raise KernelError(stale_revision("end the current module term before assigning a successor"))
        return [self._save(handles, MEMBER_TERM, object_id, {
            "moduleId": module_id, "moduleRef": data["moduleRef"], "principalId": principal,
            "sessionId": session, "role": role, "basisRef": basis, "state": "active",
            "previousTermRef": data["expectedRef"], "grantedBy": self.scope.principal_id,
            "grantedBySessionId": self.scope.session_id,
        }, current)]

    def _end_member(self, handles, data):
        _fields(data, ("moduleRef", "expectedRef", "reason"))
        module, _ = self._exact_record(data["moduleRef"], MODULE)
        current = self._head(data["expectedRef"], MEMBER_TERM)
        body = current[1]["payload"]
        if body["moduleId"] != module.object_id or body["state"] != "active":
            raise KernelError(stale_revision("module membership is no longer active"))
        return [self._save(handles, MEMBER_TERM, current[0].object_id, {
            **body, "state": "ended", "endReason": _text(data["reason"], 400),
            "endedBy": self.scope.principal_id, "endedBySessionId": self.scope.session_id,
        }, current)]

    def _intent_id(self, module_id, client_id):
        if not isinstance(client_id, str) or not _KEY.fullmatch(client_id):
            _invalid("invalid collaboration client intent ID")
        return "intent-" + sha256_digest([module_id, self.scope.principal_id, self.scope.session_id, client_id])

    def _prepare(self, handles, data):
        _fields(data, ("moduleRef", "clientIntentId", "name", "purpose"), ("workRef",))
        module_id = self._module(data["moduleRef"])
        actor = active_term(self.store, self.scope, module_id)
        work = data.get("workRef")
        work_id = None
        if work is not None:
            work_row = self._head(work, WORK)
            if work_row[1]["payload"].get("moduleId") != module_id:
                _invalid("work does not belong to the conversation module")
            work_id = work_row[0].object_id
        object_id = self._intent_id(module_id, data["clientIntentId"])
        digest = sha256_digest(data)
        current = _current(self.store, CONVERSATION_INTENT, object_id)
        if current is not None:
            if current[1]["payload"]["inputHash"] != digest:
                raise KernelError(idempotency_conflict("module conversation intent input changed"))
            return [current[0]]
        if work_id is not None:
            ProjectWorkbenchService(self.store, self.scope, None, None)._check_native_capacity(work_id)
        else:
            # Bound intents continue to occupy their slot. Count under the same
            # write transaction as the reservation so two windows cannot take slot 24.
            used = self.store.conn.execute(
                "SELECT COUNT(*) FROM entity_head h JOIN revision r USING (project_id,type,object_id,revision_id)"
                " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
                " AND json_extract(r.payload_json,'$.moduleId')=? AND json_extract(r.payload_json,'$.workId') IS NULL"
                " AND json_extract(r.payload_json,'$.phase') IN ('reserved','dispatched','bound')",
                (self.store.project_id, CONVERSATION_INTENT, module_id),
            ).fetchone()[0]
            if used >= _NATIVE_SESSION_LIMIT:
                _invalid("too many independent conversations linked or reserved for this module")
        return [self._save(handles, CONVERSATION_INTENT, object_id, {
            "clientIntentId": data["clientIntentId"], "moduleId": module_id, "moduleRef": data["moduleRef"],
            "workId": work_id, "workRef": work, "actorRef": actor, "phase": "reserved", "inputHash": digest,
            "operatorSessionId": self.scope.session_id, "operatorPrincipalId": self.scope.principal_id,
            "name": _text(data["name"], 120), "purpose": _text(data["purpose"], 1600),
        })]

    def _intent(self, data):
        module, _ = self._exact_record(data["moduleRef"], MODULE)
        current = self._head(data["expectedIntentRef"], CONVERSATION_INTENT)
        body = current[1]["payload"]
        if current[0].object_id != self._intent_id(module.object_id, data["clientIntentId"]):
            raise KernelError(reference_not_found("module conversation intent is unavailable"))
        if active_term(self.store, self.scope, module.object_id) != body["actorRef"]:
            raise KernelError(stale_revision("the module conversation intent's actor term changed"))
        if data["moduleRef"] != body["moduleRef"]:
            raise KernelError(idempotency_conflict("original module conversation input changed"))
        return current, body

    def _claim_create(self, handles, data):
        _fields(data, ("moduleRef", "clientIntentId", "expectedIntentRef"))
        current, body = self._intent(data)
        if body["phase"] != "reserved":
            raise KernelError(stale_revision("module conversation creation was already dispatched"))
        return [self._save(handles, CONVERSATION_INTENT, current[0].object_id,
                           {**body, "phase": "dispatched"}, current)]

    def _cancel_create(self, handles, data):
        _fields(data, ("moduleRef", "clientIntentId", "expectedIntentRef"))
        current, body = self._intent(data)
        if body["phase"] != "reserved":
            raise KernelError(stale_revision("only a reserved module conversation can be cancelled"))
        return [self._save(handles, CONVERSATION_INTENT, current[0].object_id,
                           {**body, "phase": "cancelled"}, current)]

    def _link(self, handles, data, source):
        _fields(data, ("moduleRef", "clientIntentId", "expectedIntentRef", "sessionId"))
        current, body = self._intent(data)
        session = data["sessionId"]
        if (not isinstance(source, dict) or source.get("sessionId") != session
                or not all(isinstance(value, str) and _SESSION.fullmatch(value)
                           for value in (session, source.get("host"), source.get("workspaceId")))):
            raise KernelError(required_fact_unknown("verified native conversation binding is unavailable"))
        if body["phase"] == "bound":
            existing, _ = self._exact_record(body["conversationRef"], CONVERSATION)
            if body["sessionId"] != session:
                raise KernelError(stale_revision("module conversation intent already has a native binding"))
            return [existing, current[0]]
        if body["phase"] == "cancelled" or (body["phase"] == "dispatched" and source.get("correlatesToIntent") is not True):
            raise KernelError(stale_revision("native conversation does not match the dispatched intent"))
        conversation_id = "conversation-" + sha256_digest([source["host"], source["workspaceId"], session])
        if _current(self.store, CONVERSATION, conversation_id) is not None:
            raise KernelError(stale_revision("native conversation already has a module binding"))
        binding = _current(self.store, NATIVE_BINDING, session)
        if binding is not None and binding[1]["payload"]["workId"] != body["workId"]:
            raise KernelError(stale_revision("native conversation already has a different work binding"))
        bindings = []
        if body["workRef"] is not None:
            bindings = ProjectWorkbenchService(self.store, self.scope, None, None)._bind_work_conversation(
                handles, {"workRef": body["workRef"], "sessionId": session}, {"sessionId": session}, reserved=True,
            )
        conversation = self._save(handles, CONVERSATION, conversation_id, {
            **{field: body[field] for field in ("moduleId", "moduleRef", "workId", "workRef", "name", "purpose", "actorRef")},
            "sessionId": session, "host": source["host"], "workspaceId": source["workspaceId"],
            "state": "active", "creationIntentRef": data["expectedIntentRef"],
        })
        return [conversation, self._save(handles, CONVERSATION_INTENT, current[0].object_id, {
            **body, "phase": "bound", "sessionId": session, "conversationRef": self._pin(conversation),
        }, current), *bindings]

    def _conversation(self, pin, *, actor=False):
        ref, row, _ = self._head(pin, CONVERSATION)
        body = row["payload"]
        if body["state"] != "active" or actor and body["sessionId"] != self.scope.session_id:
            raise KernelError(reference_not_found("active module conversation is unavailable"))
        return ref, body

    def _route(self, data):
        _, sender = self._conversation(data["senderConversationRef"], actor=True)
        actor = active_term(self.store, self.scope, sender["moduleId"])
        recipient_id = self._module(data["recipientModuleRef"])
        recipient_pin = data.get("recipientConversationRef")
        if recipient_pin is not None:
            _, recipient = self._conversation(recipient_pin)
            if recipient["moduleId"] != recipient_id:
                _invalid("recipient conversation does not belong to the addressed module")
        return {"senderConversationRef": data["senderConversationRef"], "senderModuleId": sender["moduleId"],
                "senderSessionId": sender["sessionId"], "actorRef": actor,
                "recipientModuleRef": data["recipientModuleRef"], "recipientModuleId": recipient_id,
                "recipientConversationRef": recipient_pin,
                "recipientSessionId": None if recipient_pin is None else recipient["sessionId"]}

    def _create_record(self, handles, action, kind, client_id, body, data):
        scope_key = self._intent_id(body["senderModuleId"], client_id)
        object_id = f"{kind}-" + sha256_digest([scope_key, action])
        digest = sha256_digest(data)
        current = _current(self.store, kind, object_id)
        if current is not None:
            if current[1]["payload"]["inputHash"] != digest:
                raise KernelError(idempotency_conflict("original collaboration intent input changed"))
            return current[0], False
        return self._save(handles, kind, object_id, {**body, "inputHash": digest, "clientIntentId": client_id}), True

    def _share(self, handles, data, source):
        _fields(data, ("clientIntentId", "senderConversationRef", "recipientModuleRef", "entries"),
                ("recipientConversationRef", "correctsRef"))
        route = self._route(data)
        entries = data["entries"]
        if not isinstance(entries, list) or not 1 <= len(entries) <= 24:
            _invalid("share at least one and at most 24 ordered context entries")
        verified = {}
        for entry in entries:
            _fields(entry, ("id", "kind", "text"), ("basisRef", "source"))
            entry_id = entry["id"]
            if not isinstance(entry_id, str) or not _KEY.fullmatch(entry_id) or entry_id in verified:
                _invalid("context entry IDs must be valid and unique")
            if entry["kind"] not in {"claim", "exception", "objection", "unknown"}:
                _invalid("invalid context entry kind")
            text = _text(entry["text"], 2000)
            basis = self._basis(entry["basisRef"]) if "basisRef" in entry else None
            fragment = entry.get("source")
            if fragment is not None and (not isinstance(source, dict) or source.get(entry_id) != fragment):
                raise KernelError(required_fact_unknown("the exact selected conversation fragment is unavailable"))
            if fragment is not None:
                text = entry["text"]
            if basis is None and fragment is None:
                _invalid("each context entry requires an exact reference or verified source fragment")
            verified[entry_id] = {"id": entry_id, "kind": entry["kind"], "text": text,
                                  "basisRef": basis, "source": fragment}
        corrects = data.get("correctsRef")
        if corrects is not None:
            prior = self._head(corrects, PACKET)[1]["payload"]
            self._require_sender(prior)
            if prior["state"] != "retracted":
                raise KernelError(stale_revision("superseded packet must be withdrawn first"))
        ref, _ = self._create_record(handles, SHARE, PACKET, data["clientIntentId"], {
            **route, "entries": list(verified.values()), "state": "shared", "correctsRef": corrects,
            "sourceWatermark": str(handles.records.commit_seq - 1),
        }, data)
        return [ref]

    def _require_sender(self, body):
        if body["senderSessionId"] != self.scope.session_id:
            raise KernelError(reference_not_found("addressed conversation item is unavailable"))
        return active_term(self.store, self.scope, body["senderModuleId"])

    def _retract_packet(self, handles, data):
        _fields(data, ("expectedRef", "reason"))
        current = self._head(data["expectedRef"], PACKET)
        body = current[1]["payload"]
        actor = self._require_sender(body)
        if body["state"] != "shared":
            raise KernelError(stale_revision("context packet was already withdrawn"))
        return [self._save(handles, PACKET, current[0].object_id, {
            **body, "state": "retracted", "withdrawnByRef": actor,
            "withdrawalReason": _text(data["reason"], 400),
        }, current)]

    def _dispatch(self, handles, message_ref, kind, module_id, session_id, actor_ref=None):
        object_id = "dispatch-" + sha256_digest([message_ref.to_dict(), kind])
        return self._save(handles, DISPATCH, object_id, {
            "messageRef": self._pin(message_ref), "kind": kind, "recipientModuleId": module_id,
            "recipientSessionId": session_id, "recipientActorRef": actor_ref,
            "phase": "pending", "hostDelivery": "unknown", "consumption": "unknown",
        })

    def _write_question(self, handles, data, corrects=None):
        route = self._route(data)
        packet = self._head(data["packetRef"], PACKET)[1]["payload"]
        if packet["state"] != "shared" or any(packet[field] != route[field] for field in (
            "senderConversationRef", "recipientModuleId", "recipientConversationRef",
        )):
            raise KernelError(reference_not_found("the packet is not shared with this address"))
        work = data.get("workRef")
        if work is not None:
            self._exact_record(work, WORK)
        deliverable = data.get("deliverableRef")
        if deliverable is not None:
            _, row = self._exact_record(deliverable, "work_deliverable")
            if work is None or row["payload"]["workRef"]["object_id"] != work["object_id"]:
                _invalid("deliverable does not belong to the addressed work")
        question, created = self._create_record(handles, ASK, QUESTION, data["clientIntentId"], {
            **route, "state": "open", "packetRef": data["packetRef"], "workRef": work,
            "deliverableRef": deliverable, "question": _text(data["question"], 2500), "correctsRef": corrects,
        }, {**data, "correctsRef": corrects})
        if not created:
            return [question]
        return [question, self._dispatch(handles, question, "question", route["recipientModuleId"],
                                         route["recipientSessionId"])]

    def _ask(self, handles, data):
        _fields(data, ("clientIntentId", "senderConversationRef", "recipientModuleRef", "packetRef", "question"),
                ("recipientConversationRef", "workRef", "deliverableRef"))
        return self._write_question(handles, data)

    def _recipient(self, body, conversation_pin=None):
        session = body["recipientSessionId"]
        if session is not None and session != self.scope.session_id:
            raise KernelError(reference_not_found("addressed conversation item is unavailable"))
        actor = active_term(self.store, self.scope, body["recipientModuleId"])
        if conversation_pin is not None:
            _, conversation = self._conversation(conversation_pin, actor=True)
            if conversation["moduleId"] != body["recipientModuleId"]:
                raise KernelError(reference_not_found("receiving conversation is unavailable"))
        return actor

    def _active_packet(self, pin):
        body = self._head(pin, PACKET)[1]["payload"]
        if body["state"] != "shared":
            raise KernelError(reference_not_found("context packet has been withdrawn"))
        return body

    def _claim(self, handles, data):
        _fields(data, ("expectedRef", "recipientConversationRef"))
        current = self._head(data["expectedRef"], QUESTION)
        body = current[1]["payload"]
        actor = self._recipient(body, data["recipientConversationRef"])
        self._active_packet(body["packetRef"])
        if body["state"] != "open":
            raise KernelError(stale_revision("question is no longer available to claim"))
        question = self._save(handles, QUESTION, current[0].object_id, {
            **body, "state": "claimed", "claimedByRef": actor, "claimedSessionId": self.scope.session_id,
            "claimedConversationRef": data["recipientConversationRef"],
        }, current)
        return [question, self._dispatch(handles, question, "claim", body["recipientModuleId"],
                                         self.scope.session_id, actor)]

    def _reply(self, handles, data):
        _fields(data, ("clientIntentId", "questionRef", "expectedRef", "reply", "citedEntries", "unresolved"))
        original, original_row = self._exact_record(data["questionRef"], QUESTION)
        current = self._head(data["expectedRef"], QUESTION)
        body = current[1]["payload"]
        actor = self._recipient(body)
        if (original.object_id != current[0].object_id or original_row["payload"]["state"] != "open"
                or (body["state"] == "claimed" and actor != body["claimedByRef"])
                or (body["state"] == "open" and body["recipientSessionId"] is None)
                or body["state"] not in {"open", "claimed"}):
            raise KernelError(stale_revision("question or receiving term is no longer available for reply"))
        packet = self._active_packet(body["packetRef"])
        cited = data["citedEntries"]
        if not isinstance(cited, list) or len(cited) > 24:
            _invalid("invalid question citations")
        entry_ids = {entry["id"] for entry in packet["entries"]}
        for entry in cited:
            _fields(entry, ("packetRef", "entryId"))
            if (entry["packetRef"] != body["packetRef"] or not isinstance(entry["entryId"], str)
                    or entry["entryId"] not in entry_ids):
                _invalid("citation is outside the addressed packet version")
        self._intent_id(body["recipientModuleId"], data["clientIntentId"])
        question = self._save(handles, QUESTION, current[0].object_id, {
            **body, "state": "replied", "reply": {
                "clientIntentId": data["clientIntentId"], "questionRef": data["questionRef"], "packetRef": body["packetRef"],
                "actorRef": actor, "text": _text(data["reply"], 4000), "citedEntries": cited,
                "unresolved": _texts(data["unresolved"], 24, 400),
            },
        }, current)
        return [question, self._dispatch(handles, question, "reply", body["senderModuleId"], body["senderSessionId"])]

    def _finish(self, handles, data, state):
        _fields(data, ("expectedRef", "reason"))
        current = self._head(data["expectedRef"], QUESTION)
        body = current[1]["payload"]
        actor = self._require_sender(body)
        if body["state"] in {"closed", "retracted"}:
            raise KernelError(stale_revision("question already ended"))
        question = self._save(handles, QUESTION, current[0].object_id, {
            **body, "state": state, "endedByRef": actor, "endReason": _text(data["reason"], 400),
        }, current)
        if state != "retracted":
            return [question]
        return [question, self._dispatch(handles, question, "withdrawal", body["recipientModuleId"],
                                         body.get("claimedSessionId", body["recipientSessionId"]))]

    def _close(self, handles, data):
        return self._finish(handles, data, "closed")

    def _retract(self, handles, data):
        return self._finish(handles, data, "retracted")

    def _correct(self, handles, data):
        _fields(data, ("expectedRef", "replacement"))
        current = self._head(data["expectedRef"], QUESTION)
        body = current[1]["payload"]
        self._require_sender(body)
        if body["state"] != "retracted" or body.get("correctedByRef") is not None:
            raise KernelError(stale_revision("only an uncorrected withdrawn question can be corrected"))
        replacement = data["replacement"]
        _fields(replacement, ("clientIntentId", "senderConversationRef", "recipientModuleRef", "packetRef", "question"),
                ("recipientConversationRef", "workRef", "deliverableRef"))
        refs = self._write_question(handles, replacement, corrects=data["expectedRef"])
        return [*refs, self._save(handles, QUESTION, current[0].object_id, {
            **body, "correctedByRef": self._pin(refs[0]),
        }, current)]
