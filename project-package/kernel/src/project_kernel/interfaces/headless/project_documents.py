"""Published document discovery and source visibility for the host workbench."""

import json

from ...application.project_workbench import BASIS_ID, DOCUMENT, MODULE, PRESENTATION, REQUIREMENT
from ...application.semantic_records.models import OBJECT_TYPE as SEMANTIC_RECORD
from ...contracts.dto import ObjectRef

_DOCUMENT_KINDS = ("architecture", "requirement", "decision")
_PUBLISHED_STATES = ("published", "approved", "adopted")
_PUBLIC_DOCUMENT_SOURCES = {REQUIREMENT, MODULE, PRESENTATION, DOCUMENT}


def published_semantic_document(store, record, as_of):
    return (record.get("record_type") in _DOCUMENT_KINDS and record.get("status") in _PUBLISHED_STATES
            and record.get("scope") == "project" and record.get("data_class") == "project_fact"
            and record.get("conversation_id") is None and record.get("task_id") is None
            and isinstance(record.get("sections"), dict) and bool(record["sections"])
            and _known_public_sources(store, record.get("source_refs", []), record.get("relations", []), as_of))


def _known_public_sources(store, sources, relations, as_of):
    verified = set()
    visiting = set()
    remaining = 512

    def known(value, depth):
        nonlocal remaining
        remaining -= 1
        if remaining < 0 or depth > 16:
            return False
        ref, digest = ObjectRef.from_dict(value["ref"]), value["digest"]
        key = (ref, digest)
        if key in verified:
            return True
        if key in visiting or ref.project_id != store.project_id:
            return False
        params = (ref.project_id, ref.object_type, ref.object_id, ref.revision_id, digest, as_of)
        exact = " FROM revision WHERE project_id=? AND type=? AND object_id=? AND revision_id=? AND digest=? AND commit_seq<=?"
        if ref.object_type in _PUBLIC_DOCUMENT_SOURCES:
            valid = ((ref.object_type != REQUIREMENT or ref.object_id == BASIS_ID)
                     and store.conn.execute("SELECT 1" + exact, params).fetchone() is not None)
        elif ref.object_type == SEMANTIC_RECORD and store.semantic_record_visible(ref, as_of_seq=as_of):
            source = store.conn.execute(
                "SELECT json_extract(payload_json,'$.scope'),json_extract(payload_json,'$.data_class'),"
                " json_extract(payload_json,'$.record_type'),json_extract(payload_json,'$.status'),"
                " json_extract(payload_json,'$.source_refs'),json_extract(payload_json,'$.relations')"
                + exact +
                " AND json_extract(payload_json,'$.conversation_id') IS NULL AND json_extract(payload_json,'$.task_id') IS NULL"
                " AND json_type(payload_json,'$.sections')='object' AND json_extract(payload_json,'$.sections')<>'{}'",
                params,
            ).fetchone()
            if (source is None or source[0] != "project" or source[1] != "project_fact"
                    or source[2] not in _DOCUMENT_KINDS or source[3] not in _PUBLISHED_STATES):
                return False
            visiting.add(key)
            valid = all(known(item, depth + 1) for fields in source[4:] for item in json.loads(fields or "[]"))
            visiting.remove(key)
        else:
            return False
        if valid:
            verified.add(key)
        return valid

    try:
        return all(known(item, 1) for item in (*sources, *relations))
    except (KeyError, TypeError, ValueError):
        return False


def _document_summary(store, row, source, record_type):
    module_id = row[5]
    ref = ObjectRef(store.project_id, record_type, row[0], row[1])
    return {"id": row[0] if record_type == DOCUMENT else "semantic-" + row[0],
            "ref": {**ref.to_dict(), "digest": row[2]}, "title": row[3], "scope": "module" if module_id else "project",
            "moduleId": module_id, "kind": row[4], "summary": row[6] or "", "source": source}


def read_saved_documents(store, as_of, truncated):
    head_join = (
        " FROM head_history h JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
        " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
        " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
        " AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j"
        " WHERE (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)"
        " AND j.commit_seq<=?)"
    )
    rows = store.conn.execute(
        "SELECT r.object_id,r.revision_id,r.digest,json_extract(r.payload_json,'$.title'),"
        " json_extract(r.payload_json,'$.kind'),json_extract(r.payload_json,'$.moduleId'),NULL"
        + head_join + " ORDER BY h.commit_seq DESC,r.object_id LIMIT 202",
        (store.project_id, DOCUMENT, as_of),
    ).fetchall()
    if len(rows) > 201:
        truncated.add("documents")
    docs = [_document_summary(store, row, "project-document", DOCUMENT) for row in rows[:201]]
    published = store.conn.execute(
        "SELECT r.object_id,r.revision_id,r.digest,substr(json_extract(r.payload_json,'$.title'),1,160),"
        " json_extract(r.payload_json,'$.record_type'),NULL,substr(json_extract(r.payload_json,'$.summary'),1,400),"
        " json_extract(r.payload_json,'$.source_refs'),json_extract(r.payload_json,'$.relations')"
        + head_join +
        " AND json_extract(r.payload_json,'$.scope')='project'"
        " AND json_extract(r.payload_json,'$.data_class')='project_fact'"
        " AND json_extract(r.payload_json,'$.record_type') IN (?,?,?)"
        " AND json_extract(r.payload_json,'$.status') IN (?,?,?)"
        " AND json_extract(r.payload_json,'$.conversation_id') IS NULL"
        " AND json_extract(r.payload_json,'$.task_id') IS NULL"
        " AND json_type(r.payload_json,'$.sections')='object' AND json_extract(r.payload_json,'$.sections')<>'{}'"
        " ORDER BY h.commit_seq DESC,r.object_id",
        (store.project_id, SEMANTIC_RECORD, as_of, *_DOCUMENT_KINDS, *_PUBLISHED_STATES),
    )
    # Stream candidates in the host snapshot until an additional visible record proves truncation.
    visible_published = []
    for row in published:
        ref = ObjectRef(store.project_id, SEMANTIC_RECORD, row[0], row[1])
        if (store.semantic_record_visible(ref, as_of_seq=as_of)
                and _known_public_sources(store, json.loads(row[7] or "[]"), json.loads(row[8] or "[]"), as_of)):
            if len(visible_published) == 32:
                truncated.add("documents")
                break
            visible_published.append(_document_summary(store, row, "semantic-record", SEMANTIC_RECORD))
    return [*docs, *visible_published]
