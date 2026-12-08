"""Read addressed collaboration records at a fixed watermark under current authority."""

import json

from ...application.module_collaboration import (
    CONVERSATION,
    CONVERSATION_INTENT,
    DISPATCH,
    MEMBER_TERM,
    PACKET,
    QUESTION,
    _current,
    active_term,
)
from ...application.project_workbench import _KEY, MODULE, _exact
from ...application.security import require_scope
from ...contracts import sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, reference_not_found
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope, decode_page_token, encode_page_token

COLLABORATION_KINDS = frozenset({
    "module-conversations", "module-conversation-intent", "module-members", "conversation-questions", "module-questions",
})
COLLABORATION_RECORD_TYPES = frozenset({CONVERSATION, CONVERSATION_INTENT, MEMBER_TERM, PACKET, QUESTION})


def _missing():
    raise KernelError(reference_not_found("collaboration record is unavailable in this session"))


def _term(store, scope, module_id):
    try:
        return active_term(store, scope, module_id)
    except KernelError as error:
        if error.error.code == "PERMISSION_DENIED":
            _missing()
        raise


def _actor(store, scope, body):
    if body["senderSessionId"] == scope.session_id:
        _term(store, scope, body["senderModuleId"])
        return "sender"
    if body["recipientSessionId"] not in {scope.session_id, None}:
        _missing()
    _term(store, scope, body["recipientModuleId"])
    return "recipient"


def _group_packet_claimed(store, scope, pin):
    rows = store.conn.execute(
        "SELECT r.payload_json FROM entity_head h JOIN revision r USING(project_id,type,object_id,revision_id)"
        " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
        " AND json_extract(r.payload_json,'$.packetRef.object_id')=?"
        " AND json_extract(r.payload_json,'$.claimedSessionId')=?",
        (store.project_id, QUESTION, pin["object_id"], scope.session_id),
    )
    return any(body["packetRef"] == pin and body["state"] != "retracted"
               and body["claimedByRef"] == _term(store, scope, body["recipientModuleId"])
               for (raw,) in rows for body in (json.loads(raw),))


def _question_body(store, scope, record, current):
    side = _actor(store, scope, current)
    if side == "sender":
        return record
    packet = _current(store, PACKET, current["packetRef"]["object_id"])
    stub = {"state": record["state"], "packetAvailable": False}
    if current["state"] == "retracted" or packet is None or packet[1]["payload"]["state"] != "shared":
        return stub
    if current["recipientSessionId"] is None:
        term = _term(store, scope, current["recipientModuleId"])
        if current.get("claimedByRef") != term:
            return {**stub, "recipientModuleId": current["recipientModuleId"], "queue": "module"}
    return {**record, "packetAvailable": True}


def _question_dispatches(store, scope, ref, current, watermark):
    side = _actor(store, scope, current)
    rows = store.conn.execute(
        "SELECT r.object_id,r.payload_json FROM revision r WHERE r.project_id=? AND r.type=?"
        " AND r.commit_seq<=? AND json_extract(r.payload_json,'$.messageRef.object_id')=?"
        " ORDER BY r.commit_seq,r.object_id",
        (store.project_id, DISPATCH, watermark, ref.object_id),
    )
    results = []
    for object_id, raw in rows:
        body = json.loads(raw)
        if side == "recipient" and (body["kind"] == "reply" or body["recipientSessionId"] not in {None, scope.session_id}):
            continue
        if side == "recipient" and current["state"] == "retracted" and body["kind"] != "withdrawal":
            continue
        results.append({"id": object_id, "kind": body["kind"], "phase": body["phase"],
                        "hostDelivery": body["hostDelivery"], "consumption": body["consumption"]})
    return results


def read_collaboration_record(store, scope, pin, watermark):
    require_scope(store, scope, "project.read")
    ref = ObjectRef.from_dict(pin)
    if ref.project_id != store.project_id or ref.object_type not in COLLABORATION_RECORD_TYPES or not scope.session_id:
        _missing()
    row = store.get_revision(ref, as_of_seq=watermark)
    current = _current(store, ref.object_type, ref.object_id)
    if row is None or current is None or row["digest"] != pin.get("digest"):
        _missing()
    body, now = row["payload"], current[1]["payload"]
    if ref.object_type == CONVERSATION:
        _term(store, scope, now["moduleId"])
    elif ref.object_type == CONVERSATION_INTENT:
        if (now["operatorPrincipalId"], now["operatorSessionId"]) != (scope.principal_id, scope.session_id):
            _missing()
        _term(store, scope, now["moduleId"])
    elif ref.object_type == MEMBER_TERM:
        if not scope.has("project.admin") and (now["principalId"], now["sessionId"]) != (scope.principal_id, scope.session_id):
            _missing()
    elif ref.object_type == PACKET:
        side = _actor(store, scope, now)
        if side == "recipient" and (now["state"] != "shared"
                or now["recipientSessionId"] is None and not _group_packet_claimed(store, scope, pin)):
            _missing()
    elif ref.object_type == QUESTION:
        body = _question_body(store, scope, body, now)
        body = {**body, "dispatches": _question_dispatches(store, scope, ref, now, watermark)}
    else:
        _missing()
    return {"schema": "project-continuity-record/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(watermark), "ref": pin,
            "current": store.head_as_of(ref.object_type, ref.object_id, "current", watermark) == ref.revision_id,
            "source": {"commitSeq": str(row["commit_seq"])}, "record": body}


def _result(store, kind, watermark, items, cursor=None, **keys):
    return {"schema": "project-directory/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(watermark), "kind": kind, "items": items, "nextCursor": cursor, **keys}


def read_collaboration_directory(store, scope, *, kind, module_id=None, conversation_id=None, client_intent_id=None,
                                 as_of=None, search="", cursor=None, limit=50):
    if (not scope.session_id or search or type(limit) is not int or not 1 <= limit <= 50
            or cursor is not None and (not isinstance(cursor, str) or len(cursor) > 2048)):
        raise KernelError(invalid_input("invalid collaboration directory filters"))
    by_conversation = kind == "conversation-questions"
    if (by_conversation and (not isinstance(conversation_id, str) or not _KEY.fullmatch(conversation_id)
                             or module_id is not None)
            or not by_conversation and (not isinstance(module_id, str) or not _KEY.fullmatch(module_id)
                                        or conversation_id is not None)):
        raise KernelError(invalid_input("invalid collaboration target"))
    by_intent = kind == "module-conversation-intent"
    if (by_intent and (not isinstance(client_intent_id, str) or not _KEY.fullmatch(client_intent_id)
                       or cursor is not None or limit != 50)
            or not by_intent and client_intent_id is not None):
        raise KernelError(invalid_input("invalid module conversation intent lookup"))
    binding = dict(query="workbench.project-directory", project_id=store.project_id, store_id=store.store_id,
                   filter_hash=sha256_digest([kind, module_id, conversation_id, scope.principal_id, scope.session_id]))
    after = ""
    if cursor is not None:
        as_of, after = decode_page_token(cursor, requested_as_of=as_of, **binding)
        if not _KEY.fullmatch(after):
            raise KernelError(invalid_input("invalid collaboration directory position"))
    with QueryService(store)._read_tx():
        watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(as_of)
        if by_conversation:
            conversation = _current(store, CONVERSATION, conversation_id)
            if conversation is None or conversation[1]["payload"]["sessionId"] != scope.session_id:
                _missing()
            module_id = conversation[1]["payload"]["moduleId"]
        if kind != "module-members":
            _term(store, scope, module_id)
        if store.head_as_of(MODULE, module_id, "current", watermark) is None:
            _missing()
        if by_intent:
            object_id = "intent-" + sha256_digest([module_id, scope.principal_id, scope.session_id, client_intent_id])
            revision = store.head_as_of(CONVERSATION_INTENT, object_id, "current", watermark)
            if revision is None:
                _missing()
            ref = ObjectRef(store.project_id, CONVERSATION_INTENT, object_id, revision)
            row = store.get_revision(ref, as_of_seq=watermark)
            body = read_collaboration_record(store, scope, _exact(ref, row), watermark)["record"]
            fields = ("name", "purpose", "phase", "workId", "sessionId", "conversationRef")
            return _result(store, kind, watermark, [{"id": client_intent_id, "ref": _exact(ref, row),
                                                      **{field: body.get(field) for field in fields}}],
                           moduleId=module_id, clientIntentId=client_intent_id)
        if kind == "module-conversations":
            record_type = CONVERSATION
            where = "json_extract(r.payload_json,'$.moduleId')=:module"
        elif kind == "module-members":
            record_type = MEMBER_TERM
            where = ("json_extract(r.payload_json,'$.moduleId')=:module AND (:admin OR ("
                     "json_extract(r.payload_json,'$.principalId')=:principal"
                     " AND json_extract(r.payload_json,'$.sessionId')=:session))")
        elif kind == "module-questions":
            record_type = QUESTION
            where = ("json_extract(r.payload_json,'$.recipientModuleId')=:module"
                     " AND json_extract(r.payload_json,'$.recipientSessionId') IS NULL")
        else:
            record_type = QUESTION
            where = ("(json_extract(r.payload_json,'$.senderConversationRef.object_id')=:conversation"
                     " OR json_extract(r.payload_json,'$.recipientConversationRef.object_id')=:conversation"
                     " OR json_extract(r.payload_json,'$.claimedConversationRef.object_id')=:conversation)")
        rows = store.conn.execute(
            "SELECT r.object_id,r.revision_id,r.digest,r.payload_json FROM revision r"
            " WHERE r.project_id=:project AND r.type=:record AND r.object_id>:after"
            " AND r.revision_id=(SELECT revision_id FROM head_history h"
            " WHERE h.project_id=r.project_id AND h.type=r.type AND h.object_id=r.object_id"
            " AND h.pointer_name='current' AND h.commit_seq<=:seq ORDER BY h.commit_seq DESC LIMIT 1)"
            f" AND {where} ORDER BY r.object_id LIMIT :limit",
            {"project": store.project_id, "record": record_type, "after": after, "seq": watermark,
             "module": module_id, "conversation": conversation_id, "limit": limit + 1,
             "admin": scope.has("project.admin"), "principal": scope.principal_id, "session": scope.session_id},
        ).fetchall()
        items = []
        for object_id, revision, digest, raw in rows[:limit]:
            ref = {**ObjectRef(store.project_id, record_type, object_id, revision).to_dict(), "digest": digest}
            body = json.loads(raw)
            if record_type == QUESTION:
                current = _current(store, QUESTION, object_id)
                body = _question_body(store, scope, body, current[1]["payload"])
                fields = ("state", "question", "recipientModuleId", "queue", "packetAvailable")
            elif record_type == MEMBER_TERM:
                fields = ("role", "sessionId", "principalId", "state", "basisRef")
            else:
                fields = ("name", "purpose", "workId", "sessionId", "state")
            items.append({"id": object_id, "ref": ref, **{key: body[key] for key in fields if key in body}})
    next_cursor = encode_page_token(**binding, as_of_seq=watermark, last_key=items[-1]["id"]) if len(rows) > limit else None
    extra = {"conversationId": conversation_id} if by_conversation else {"moduleId": module_id}
    return _result(store, kind, watermark, items, next_cursor, **extra)
