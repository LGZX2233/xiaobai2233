"""Exact project evidence reads for explicitly selected DSH experience."""

from __future__ import annotations

import json

from ...application.security import require_scope
from ...contracts.dto import ObjectRef, ResolvedScope
from ...data.queries.service import QueryService

PROJECT_EXPERIENCE_TOOL = "kernel_native_project_experience"
PROJECT_LEARNING_TOOL = "kernel_native_project_learning"
MAX_REFS = 2
MAX_RESPONSE_BYTES = 7168
EXPERIENCE_SCHEMA = {
    "type": "object",
    "properties": {
        "refs": {
            "type": "array",
            "minItems": 1,
            "maxItems": MAX_REFS,
            "uniqueItems": True,
            "items": {
                "type": "object",
                "properties": {
                    "project_id": {"type": "string", "minLength": 1, "maxLength": 128},
                    "object_type": {"const": "knowledge"},
                    "object_id": {"type": "string", "minLength": 1, "maxLength": 128},
                    "revision_id": {"type": "string", "minLength": 1, "maxLength": 128},
                    "digest": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
                },
                "required": ["project_id", "object_type", "object_id", "revision_id", "digest"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["refs"],
    "additionalProperties": False,
}


def _learning_schema(action, fields, optional=()):
    return {"type": "object", "properties": {"action": {"const": action}, **fields},
            "required": ["action", *(key for key in fields if key not in optional)],
            "additionalProperties": False}


_PLATFORM = {"enum": ["win32", "darwin", "linux"]}
_OBSERVATION = {"type": "object", "maxProperties": 9}
_TEXT = {"type": "string", "minLength": 1, "maxLength": 480}
_TEXTS = {"type": "array", "minItems": 1, "maxItems": 4, "items": _TEXT}
_REF = {"type": "object", "maxProperties": 5}
_SEQUENCE = {"type": "integer", "minimum": 0}
_LEARNING_REFS = {"type": "array", "maxItems": 3, "items": _REF}
_TARGETS = {"type": "array", "maxItems": 8, "items": {"type": "string", "pattern": "^[0-9a-f]{64}$"}}
LEARNING_SCHEMA = {"oneOf": [
    _learning_schema("recall", {"text": {"type": "string", "maxLength": 8192}, "platform": _PLATFORM,
                                 "skip_refs": _LEARNING_REFS, "target_digests": _TARGETS},
                     optional=("skip_refs", "target_digests")),
    _learning_schema("draft", {"title": _TEXT, "summary": _TEXT, "conditions": _TEXTS,
                               "phrases": _TEXTS, "actions": _TEXTS, "platform": _PLATFORM,
                               "failure": _OBSERVATION, "repair": _OBSERVATION}),
    _learning_schema("deliver", {"refs": _LEARNING_REFS, "policy_ref": {"anyOf": [_REF, {"type": "null"}]},
                                  "session_id": _TEXT, "turn": _SEQUENCE, "delivery_seq": _SEQUENCE,
                                  "digest": _TEXT, "as_of_seq": _TEXT, "target_digests": _TARGETS,
                                  "context_bytes": {"type": "integer", "minimum": 1, "maximum": 4096}},
                     optional=("target_digests", "context_bytes")),
    _learning_schema("use", {"ref": _REF, "result": _OBSERVATION, "delivery_seq": _SEQUENCE,
                             "note": _TEXT, "delivery_ref": _REF}, optional=("note", "delivery_ref")),
    _learning_schema("declare", {"ref": _REF, "delivery_ref": _REF, "note": _TEXT}, optional=("note",)),
]}


def _read_entry(store, pin):
    ref = ObjectRef(pin["project_id"], pin["object_type"], pin["object_id"], pin["revision_id"])
    if ref.project_id != store.project_id or ref.object_type != "knowledge":
        return None
    head = store.get_head("knowledge", ref.object_id, "current")
    if not head or head["revision_id"] != ref.revision_id:
        return None
    row = store.get_revision(ref)
    if not row or row["digest"] != pin["digest"]:
        return None
    body = row["payload"]
    sources = body.get("source_refs")
    if (body.get("scope") != "project" or body.get("sensitivity") != "internal"
            or body.get("sharing_policy") != "project" or body.get("status") == "deprecated"
            or body.get("invalidated_by") or not isinstance(sources, list) or not 1 <= len(sources) <= 4):
        return None
    for source in map(ObjectRef.from_dict, sources):
        if source.project_id != store.project_id or store.get_revision(source) is None:
            return None
    return {
        **pin,
        **{key: body[key] for key in ("title", "claim", "valid_conditions", "source_refs")},
    }


def read_project_experience(store, scope: ResolvedScope, *, refs):
    """Project-scoped snapshot. The DSH host owns candidate selection and approval."""
    require_scope(store, scope, "project.read")
    queries = QueryService(store)
    with queries._read_tx():
        as_of_seq = queries._envelope().resolve_as_of(None)
        result = {"store_id": store.store_id, "as_of_seq": str(as_of_seq), "experiences": []}
        for pin in refs:
            entry = _read_entry(store, pin)
            if entry is None:
                continue
            result["experiences"].append(entry)
            if len(json.dumps(result, ensure_ascii=False).encode()) > MAX_RESPONSE_BYTES:
                result["experiences"].pop()
                result["omitted_for_size"] = True
        return result
