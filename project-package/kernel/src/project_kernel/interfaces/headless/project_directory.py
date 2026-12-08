"""Read registered business modules and ordinary work across the full project directory."""

import json
import re

from ...application.project_workbench import (
    BASIS_ID,
    FORMAL_BINDING,
    MODULE,
    NATIVE_BINDING,
    NATIVE_INTENT,
    PRESENTATION,
    REQUIREMENT,
    WORK,
)
from ...application.security import require_scope
from ...contracts import sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.enums import TaskPhase
from ...contracts.errors import (
    KernelError,
    invalid_input,
    reference_not_found,
    required_fact_unknown,
)
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope, decode_page_token, encode_page_token
from .group_work_participation import read_group_work_participation_page
from .module_collaboration import COLLABORATION_KINDS, read_collaboration_directory
from .project_relations import read_relation_page
from .project_workbench import project_work_continuations

_OBJECT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
_REFERENCE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
_EXACT_REF = {"project_id", "object_type", "object_id", "revision_id", "digest"}
_ANCESTOR_LIMIT = 32


def read_project_directory(store, scope, *, kind, search="", cursor=None, limit=50, module_id=None,
                           direction=None, as_of=None, work_id=None, client_intent_id=None,
                           check_ref=None, item_id=None, conversation_id=None):
    """Page by stable object ID. Each result links to its exact published revision."""
    require_scope(store, scope, "project.read")
    if kind == "work-branch-decisions":
        from .work_branch_directory import read_branch_decisions

        return read_branch_decisions(store, scope, work_id=work_id, conversation_id=conversation_id, search=search,
                                     cursor=cursor, limit=limit, as_of=as_of, module_id=module_id, direction=direction,
                                     client_intent_id=client_intent_id, check_ref=check_ref, item_id=item_id)
    if kind in COLLABORATION_KINDS:
        if any(value is not None for value in (work_id, direction, check_ref, item_id)):
            raise KernelError(invalid_input("invalid collaboration directory filters"))
        return read_collaboration_directory(store, scope, kind=kind, module_id=module_id,
                                            conversation_id=conversation_id, client_intent_id=client_intent_id,
                                            as_of=as_of, search=search, cursor=cursor, limit=limit)
    if conversation_id is not None:
        raise KernelError(invalid_input("conversation filter requires a collaboration directory"))
    if kind in ("work-branches", "work-attempts", "work-candidates", "work-checks", "module-packages", "work-check-items"):
        from .work_execution_directory import read_execution_directory

        if search != "" or direction is not None or client_intent_id is not None:
            raise KernelError(invalid_input("invalid execution directory filters"))
        return read_execution_directory(store, scope, kind=kind, cursor=cursor, limit=limit, as_of=as_of,
                                        work_id=work_id, module_id=module_id, check_ref=check_ref, item_id=item_id)
    if check_ref is not None or item_id is not None:
        raise KernelError(invalid_input("check and item filters require work-check-items"))
    if kind == "work-deliverables":
        if (bool(work_id) == bool(module_id) or search or direction is not None or client_intent_id is not None
                or type(limit) is not int or not 1 <= limit <= 50
                or not isinstance(work_id or module_id, str) or not _REFERENCE_ID.fullmatch(work_id or module_id)):
            raise KernelError(invalid_input("deliverables require one work or module filter"))
        return _deliverables(store, module_id, work_id, cursor, as_of, limit)
    kinds = ("modules", "works", "relations", "work-sessions", "participations", "work-context",
             "module-context", "work-session-intent")
    if kind not in kinds or type(limit) is not int or not 1 <= limit <= 50:
        raise KernelError(invalid_input("invalid project directory kind or limit"))
    if not isinstance(search, str) or len(search) > 160:
        raise KernelError(invalid_input("invalid project directory search"))
    if kind in ("work-context", "module-context", "work-session-intent") and (
        search or cursor is not None or limit != 50
    ):
        raise KernelError(invalid_input("directory lookup does not support search or pagination"))
    search = search.strip()
    filters = [kind, search]
    if module_id is not None and (
        kind not in ("works", "relations", "participations", "module-context")
        or not isinstance(module_id, str) or not _OBJECT_ID.fullmatch(module_id)
    ):
        raise KernelError(invalid_input("invalid module directory filter"))
    if work_id is not None and (
        kind not in ("work-sessions", "work-context", "work-session-intent")
        or not isinstance(work_id, str) or not _REFERENCE_ID.fullmatch(work_id)
    ):
        raise KernelError(invalid_input("invalid work directory filter"))
    if direction is not None and kind != "relations":
        raise KernelError(invalid_input("module direction requires kind=relations"))
    if kind == "work-session-intent":
        if (work_id is None or not isinstance(client_intent_id, str)
                or not _OBJECT_ID.fullmatch(client_intent_id)):
            raise KernelError(invalid_input("work session intent requires work_id and client_intent_id"))
    elif client_intent_id is not None:
        raise KernelError(invalid_input("invalid client intent filter"))
    if kind == "module-context" and module_id is None:
        raise KernelError(invalid_input("module context requires module_id"))
    if kind in ("module-context", "work-session-intent"):
        with QueryService(store)._read_tx():
            watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(as_of)
            if kind == "module-context":
                result = _module_context(store, module_id, watermark)
            else:
                result = _work_session_intent(store, scope, work_id, client_intent_id, watermark)
        return _directory_result(store, kind, watermark, next_cursor=None, **result)
    if kind == "relations":
        if module_id is None or search or direction not in ("parent", "children", "dependencies", "dependents"):
            raise KernelError(invalid_input("invalid module relation query"))
        filters.extend((module_id, direction))
    elif kind == "work-sessions":
        if work_id is None or search:
            raise KernelError(invalid_input("work-session directory requires work_id and no search"))
        filters.append(work_id)
    elif kind == "work-context":
        if work_id is None:
            raise KernelError(invalid_input("work context requires work_id"))
    elif kind == "participations":
        if module_id is None or search:
            raise KernelError(invalid_input("group participation directory requires module_id and no search"))
        filters.append(module_id)
    elif module_id is not None:
        filters.append(module_id)
    binding = dict(query="workbench.project-directory", project_id=store.project_id,
                   store_id=store.store_id, filter_hash=sha256_digest(filters))
    requested, after = as_of, ""
    if cursor is not None:
        if not isinstance(cursor, str) or len(cursor) > 2048:
            raise KernelError(invalid_input("invalid project directory cursor"))
        requested, after = decode_page_token(cursor, requested_as_of=as_of, **binding)
        position_id = _OBJECT_ID if kind in ("modules", "relations") else _REFERENCE_ID
        if not position_id.fullmatch(after):
            raise KernelError(invalid_input("invalid project directory position"))
    watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(requested)
    extra = {}
    if kind == "relations":
        items, more, extra = read_relation_page(store, module_id, direction, after, limit, watermark)
    elif kind == "participations":
        items, more, extra = read_group_work_participation_page(store, module_id, after, limit, watermark)
    elif kind == "work-sessions":
        items, more, extra = _work_sessions(store, work_id, after, limit, watermark)
    elif kind == "work-context":
        item, extra = _work_context(store, work_id, watermark)
        items, more = [item], False
    else:
        if module_id is not None:
            module_ref = _current_pin(store, MODULE, module_id, watermark)
            if module_ref is None:
                raise KernelError(reference_not_found("work owner module was not published at this watermark"))
            extra = {"moduleId": module_id, "moduleRef": module_ref,
                     "modulePresentationRef": _current_pin(store, PRESENTATION, module_id, watermark)}
        items, more = _directory_items(store, kind, search, after, limit, watermark, module_id)
    next_cursor = None
    if more:
        next_cursor = encode_page_token(**binding, as_of_seq=watermark, last_key=items[-1]["id"])
    return _directory_result(store, kind, watermark, items=items, next_cursor=next_cursor, **extra)


def _directory_result(store, kind, watermark, *, items, next_cursor, **extra):
    return {"schema": "project-directory/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(watermark), "kind": kind, "items": items, "nextCursor": next_cursor, **extra}


def _deliverables(store, module_id, work_id, cursor, as_of, limit):
    from ...application.work_deliverables import DELIVERABLE

    binding = dict(query="workbench.project-directory", project_id=store.project_id, store_id=store.store_id,
                   filter_hash=sha256_digest(["work-deliverables", module_id, work_id]))
    after = ""
    if cursor is not None:
        if not isinstance(cursor, str) or len(cursor) > 2048:
            raise KernelError(invalid_input("invalid deliverable cursor"))
        as_of, after = decode_page_token(cursor, requested_as_of=as_of, **binding)
    with QueryService(store)._read_tx():
        seq = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(as_of)
        if not _current_pin(store, WORK if work_id else MODULE, work_id or module_id, seq):
            raise KernelError(reference_not_found("directory owner is unavailable at this watermark"))
        rows = store.conn.execute("""
            SELECT r.object_id, r.revision_id, r.digest, r.payload_json FROM revision r
            JOIN head_history h USING (project_id, type, object_id, revision_id)
            WHERE r.project_id=:project AND r.type=:kind AND r.object_id>:after AND h.pointer_name='current'
              AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j
                  WHERE (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)
                  AND j.commit_seq<=:seq)
              AND (json_extract(r.payload_json,'$.workRef.object_id')=:work OR
                   :module IN (json_extract(r.payload_json,'$.primaryModuleRef.object_id'),
                               json_extract(r.payload_json,'$.responsibleModuleRef.object_id')))
            ORDER BY r.object_id LIMIT :size
        """, dict(project=store.project_id, kind=DELIVERABLE, after=after, seq=seq, work=work_id,
                  module=module_id, size=limit + 1)).fetchall()
    items = [{"id": oid, "ref": {**ObjectRef(store.project_id, DELIVERABLE, oid, rev).to_dict(), "digest": digest},
              **json.loads(raw)} for oid, rev, digest, raw in rows[:limit]]
    next_cursor = encode_page_token(**binding, as_of_seq=seq, last_key=items[-1]["id"]) if len(rows) > limit else None
    return _directory_result(store, "work-deliverables", seq, items=items, next_cursor=next_cursor,
                             moduleId=module_id, workId=work_id)


def _directory_rows(store, record_type, search, after, limit, watermark, *, owner=None, owner_field=None):
    label = {PRESENTATION: "$.name", WORK: "$.title", NATIVE_BINDING: "$.sessionId"}[record_type]
    return store.conn.execute(
        """
        SELECT e.object_id, r.revision_id, r.digest,
               json_extract(r.payload_json, :label) AS title,
               json_extract(r.payload_json, '$.archived'), json_extract(r.payload_json, '$.disposition'),
               CASE WHEN :owner IS NOT NULL OR :kind IN ('project_work','business_module_presentation')
                    THEN r.payload_json END, r.commit_seq
        FROM entity e
        JOIN revision r ON (r.project_id,r.type,r.object_id)=(e.project_id,e.type,e.object_id)
         AND r.revision_id=(
             SELECT h.revision_id FROM head_history h
             WHERE (h.project_id,h.type,h.object_id)=(e.project_id,e.type,e.object_id)
               AND h.pointer_name='current' AND h.commit_seq<=:seq
             ORDER BY h.commit_seq DESC LIMIT 1)
        WHERE e.project_id=:project AND e.type=:kind AND e.created_seq<=:seq AND e.object_id>:after
          AND (:owner IS NULL OR json_extract(r.payload_json, :owner_field)=:owner)
          AND (:search='' OR instr(lower(title),lower(:search)) OR instr(lower(e.object_id),lower(:search)))
        ORDER BY e.object_id LIMIT :limit
        """,
        {"project": store.project_id, "kind": record_type, "seq": watermark, "after": after,
         "label": label, "search": search, "limit": limit + 1, "owner": owner,
         "owner_field": owner_field},
    ).fetchall()


def _current_pin(store, kind, object_id, watermark):
    return _current_record(store, kind, object_id, watermark)[0]


def _current_record(store, kind, object_id, watermark):
    revision = store.head_as_of(kind, object_id, "current", watermark)
    if revision is None:
        return None, None
    ref = ObjectRef(store.project_id, kind, object_id, revision)
    row = store.get_revision(ref, as_of_seq=watermark)
    if row is None:
        return None, None
    return {**ref.to_dict(), "digest": row["digest"]}, row["payload"]


def _module_context(store, module_id, watermark):
    ref, definition = _current_record(store, MODULE, module_id, watermark)
    presentation_ref, presentation = _current_record(store, PRESENTATION, module_id, watermark)
    if ref is None and presentation_ref is None:
        raise KernelError(reference_not_found("module was not published at this watermark"))
    gaps = []

    def gap(object_id, field, reason):
        gaps.append({"id": object_id, "field": field, "reason": reason})

    if not isinstance(definition, dict):
        gap(module_id, "ref", "definition-unavailable")
        definition = {}
    if not isinstance(presentation, dict):
        gap(module_id, "presentationRef", "presentation-unavailable")
        presentation = {}
    raw_requirement = definition.get("requirementRef")
    requirement = None
    if isinstance(raw_requirement, dict) and raw_requirement.keys() == _EXACT_REF:
        requirement = _verified_pin(store, raw_requirement, REQUIREMENT, BASIS_ID, watermark)
    if ref is not None and requirement is None:
        gap(module_id, "requirementRef", "requirement-unavailable")
    parent_id = presentation.get("parentId")
    item = {"id": module_id, "title": presentation.get("name"), "ref": ref,
            "presentationRef": presentation_ref, "responsibility": definition.get("responsibility"),
            "archived": presentation.get("archived", False) if presentation_ref else None, "parentId": parent_id,
            "dependencies": definition.get("dependencies"), "requirementRef": requirement}
    if "criterionAssignment" in definition:
        item["criterionAssignment"] = definition["criterionAssignment"]
    if "portableSource" in definition:
        item["portableSource"] = definition["portableSource"]
    visited = {module_id}
    path = []
    ancestor_id = parent_id
    while ancestor_id is not None:
        if not isinstance(ancestor_id, str) or not _OBJECT_ID.fullmatch(ancestor_id):
            gap(path[-1]["id"] if path else module_id, "parentId", "invalid-ancestor")
            ancestor_id = None
            break
        if ancestor_id in visited:
            gap(ancestor_id, "parentPath", "cycle")
            ancestor_id = None
            break
        if len(path) == _ANCESTOR_LIMIT:
            break
        ancestor_ref, ancestor = _current_record(store, PRESENTATION, ancestor_id, watermark)
        if not isinstance(ancestor, dict):
            gap(ancestor_id, "presentationRef", "ancestor-unavailable")
            ancestor_id = None
            break
        visited.add(ancestor_id)
        path.append({"id": ancestor_id, "title": ancestor.get("name"), "presentationRef": ancestor_ref,
                     "archived": ancestor.get("archived", False)})
        ancestor_id = ancestor.get("parentId")
    state = "unknown" if gaps else "partial" if ancestor_id is not None else "complete"
    return {"moduleId": module_id, "items": [item], "parentPath": list(reversed(path)),
            "coverage": {"state": state, "gaps": gaps}, "nextAncestorId": ancestor_id}


def _work_session_intent(store, scope, work_id, intent_id, watermark):
    ref, body = _current_record(store, NATIVE_INTENT, intent_id, watermark)
    if (ref is None or not isinstance(body, dict) or body.get("workId") != work_id
            or (body.get("principalId"), body.get("operatorSessionId")) != (scope.principal_id, scope.session_id)):
        raise KernelError(reference_not_found("work session intent is unavailable in this session"))
    work_ref = _verified_pin(store, body.get("workRef"), WORK, work_id, watermark)
    session_id, phase = body["sessionId"], body["phase"]
    binding_ref = _verified_pin(store, body.get("bindingRef"), NATIVE_BINDING, session_id, watermark)
    if work_ref is None or (phase == "bound" and binding_ref is None):
        raise KernelError(required_fact_unknown("stored work session intent cannot be verified"))
    return {"workId": work_id, "clientIntentId": intent_id, "items": [
        {"id": intent_id, "ref": ref, "workRef": work_ref, "phase": phase,
         "sessionId": session_id, "bindingRef": binding_ref},
    ]}


def _verified_pin(store, raw, kind, object_id, watermark):
    if not isinstance(raw, dict):
        return None
    try:
        ref = ObjectRef.from_dict(raw)
    except (KeyError, TypeError, ValueError):
        return None
    if (ref.project_id, ref.object_type, ref.object_id) != (store.project_id, kind, object_id):
        return None
    row = store.get_revision(ref, as_of_seq=watermark)
    if row is None or row["digest"] != raw.get("digest"):
        return None
    return {**ref.to_dict(), "digest": row["digest"]}


def _directory_items(store, kind, search, after, limit, watermark, module_id):
    # Read the source and members at the cursor watermark. Display changes
    # committed between pages cannot change the selected names or ownership.
    is_module = kind == "modules"
    record_type = PRESENTATION if is_module else WORK
    rows = _directory_rows(store, record_type, search, after, limit, watermark,
                           owner=module_id, owner_field="$.moduleId")
    items = []
    for object_id, revision_id, digest, title, archived, disposition, body_json, commit_seq in rows[:limit]:
        ref = ObjectRef(store.project_id, record_type, object_id, revision_id)
        pin = {**ref.to_dict(), "digest": digest}
        item = {"id": object_id, "title": title, "ref": pin}
        if is_module:
            module_ref, definition = _current_record(store, MODULE, object_id, watermark)
            item.update(presentationRef=pin, archived=bool(archived), ref=module_ref)
            if isinstance(definition, dict) and "criterionAssignment" in definition:
                item["criterionAssignment"] = definition["criterionAssignment"]
            if isinstance(definition, dict) and "portableSource" in definition:
                source = definition["portableSource"]
                item["parentId"] = json.loads(body_json).get("parentId")
                item["dependencies"] = definition.get("dependencies", [])
                item["portableSource"] = {key: source[key] for key in
                                          ("projectId", "moduleId", "structureId", "doc", "dependsOn") if key in source}
        else:
            item["disposition"] = disposition
            body = json.loads(body_json)
            if "continuedFrom" in body:
                item["continuedFrom"] = body["continuedFrom"]
            if module_id is not None:
                item.update(
                    moduleId=module_id,
                    moduleRef=_verified_pin(store, body.get("moduleRef"), MODULE, module_id, commit_seq),
                    modulePresentationRef=_verified_pin(
                        store, body.get("modulePresentationRef"), PRESENTATION, module_id, commit_seq,
                    ),
                )
        items.append(item)
    if kind == "works":
        project_work_continuations(store, items, watermark)
    return items, len(rows) > limit


def _work_sessions(store, work_id, after, limit, watermark):
    work_ref = _current_pin(store, WORK, work_id, watermark)
    if work_ref is None:
        raise KernelError(reference_not_found("work was not published at this watermark"))
    rows = _directory_rows(store, NATIVE_BINDING, "", after, limit, watermark,
                           owner=work_id, owner_field="$.workId")
    items = []
    for object_id, revision_id, digest, session_id, _archived, _disposition, body_json, commit_seq in rows[:limit]:
        body = json.loads(body_json)
        pinned_work = _verified_pin(store, body.get("workRef"), WORK, work_id, commit_seq)
        if session_id != object_id or pinned_work is None:
            raise KernelError(required_fact_unknown("stored conversation binding cannot be verified"))
        ref = ObjectRef(store.project_id, NATIVE_BINDING, object_id, revision_id)
        items.append({"id": object_id, "sessionId": session_id,
                      "ref": {**ref.to_dict(), "digest": digest}, "workRef": pinned_work})
    return items, len(rows) > limit, {"workId": work_id, "workRef": work_ref}


def _work_context(store, work_id, watermark):
    work_ref, work = _current_record(store, WORK, work_id, watermark)
    if work_ref is None:
        raise KernelError(reference_not_found("work was not published at this watermark"))
    item = {"id": work_id, "title": work.get("title"), "ref": work_ref,
            "disposition": work.get("disposition"), "moduleId": work.get("moduleId")}
    for field in ("goal", "basisRef", "documentRefs", "moduleRef", "modulePresentationRef", "continuedFrom"):
        if field in work:
            item[field] = work[field]
    project_work_continuations(store, [item], watermark)
    binding = _formal_task_binding(store, work_id, watermark)
    if binding:
        item["formalBinding"] = binding
    return item, {"workId": work_id, "workRef": work_ref, "formalBinding": binding}


def _formal_task_binding(store, work_id, watermark):
    revision = store.head_as_of(FORMAL_BINDING, work_id, "current", watermark)
    if revision is None:
        return None
    ref = ObjectRef(store.project_id, FORMAL_BINDING, work_id, revision)
    row = store.get_revision(ref, as_of_seq=watermark)
    unknown = required_fact_unknown("stored formal work binding cannot be verified")
    if row is None:
        raise KernelError(unknown)
    bound_at, body = row["commit_seq"], row["payload"]
    if not isinstance(body, dict):
        raise KernelError(unknown)
    work_ref = _current_pin(store, WORK, work_id, bound_at)
    if work_ref is None or work_ref != body.get("workRef"):
        raise KernelError(unknown)

    # create-formal-root writes the task root and its exact binding in one commit.
    raw_task = body.get("taskRef")
    task_id = raw_task.get("object_id") if isinstance(raw_task, dict) else None
    bound_task = _verified_pin(store, raw_task, "task", task_id, bound_at)
    if bound_task is None or bound_task != _current_pin(store, "task", task_id, bound_at):
        raise KernelError(unknown)
    bound_row = store.get_revision(ObjectRef.from_dict(bound_task), as_of_seq=bound_at)
    if (bound_row["commit_seq"] != bound_at or not isinstance(bound_row["payload"], dict)
            or bound_row["payload"].get("task_id") != task_id):
        raise KernelError(unknown)

    task_ref = _current_pin(store, "task", task_id, watermark)
    if task_ref is None:
        raise KernelError(unknown)
    task = store.get_revision(ObjectRef.from_dict(task_ref), as_of_seq=watermark)["payload"]
    if not isinstance(task, dict):
        raise KernelError(unknown)
    phase = task.get("phase")
    if task.get("task_id") != task_id or not isinstance(phase, str) or phase not in tuple(TaskPhase):
        raise KernelError(unknown)
    return {"ref": {**ref.to_dict(), "digest": row["digest"]}, "workRef": work_ref,
            "boundTaskRef": bound_task, "taskRef": task_ref, "phase": phase}
