"""Project the ordinary workbench facts within the host's existing read snapshot."""

from __future__ import annotations

import json

from ...application.portable_binding import BINDING, BINDING_ID
from ...application.project_combination import COMBINATION_RECORD_TYPES, read_combination_view
from ...application.project_workbench import (
    BASIS_DRAFT,
    BASIS_ID,
    CONTINUE_WORK,
    DOCUMENT,
    FORMAL_BINDING,
    FORMAL_PREPARATION,
    IMPACT_DECISION,
    INTAKE,
    MODULE,
    MODULE_PROPOSAL_DECISION,
    NATIVE_BINDING,
    NATIVE_INTENT_ACTIONS,
    OUTCOME,
    PATCH_MODULE,
    PRESENTATION,
    REBASE_MODULE,
    REQUIREMENT,
    SAVE_DOCUMENT,
    SEND_INTENT,
    SOURCE,
    WORK,
    WORK_CONTINUATION,
    module_display_ids,
)
from ...application.semantic_records.models import OBJECT_TYPE as SEMANTIC_RECORD
from ...application.work_deliverables import DECISION, DELIVERABLE
from ...contracts import sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, reference_not_found, scope_mismatch
from .project_documents import published_semantic_document, read_saved_documents


def _reference(store, kind, row):
    return {**ObjectRef(store.project_id, kind, row[0], row[1]).to_dict(), "digest": row[2]}


def read_workbench_record(store, raw, as_of):
    ref = ObjectRef.from_dict(raw)
    if ref.project_id != store.project_id:
        raise KernelError(scope_mismatch("workbench record belongs to another project"))
    if ref.object_type not in {REQUIREMENT, INTAKE, BASIS_DRAFT, MODULE, PRESENTATION, DOCUMENT,
                               SEMANTIC_RECORD, WORK, WORK_CONTINUATION, SEND_INTENT,
                               FORMAL_BINDING, FORMAL_PREPARATION, NATIVE_BINDING, SOURCE, OUTCOME,
                               IMPACT_DECISION, DELIVERABLE, DECISION} | COMBINATION_RECORD_TYPES:
        raise KernelError(reference_not_found("workbench record type is unavailable"))
    if ref.object_type in {REQUIREMENT, INTAKE, BASIS_DRAFT} and ref.object_id != BASIS_ID:
        raise KernelError(reference_not_found("workbench record identity is unavailable"))
    row = store.get_revision(ref, as_of_seq=as_of)
    if row is None or row["digest"] != raw.get("digest"):
        raise KernelError(reference_not_found("exact workbench record is unavailable"))
    record = row["payload"]
    if ref.object_type == SEMANTIC_RECORD:
        if not published_semantic_document(store, record, as_of):
            raise KernelError(reference_not_found("exact workbench record is unavailable"))
        # The document itself is published. Its input references and metadata can
        # identify private material and do not confer permission to read it.
        record = {key: record[key] for key in ("record_type", "scope", "status", "title", "summary", "sections", "unknowns")
                  if key in record}
    head = store.head_as_of(ref.object_type, ref.object_id, "current", as_of)
    return {"schema": "project-continuity-record/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(as_of), "ref": raw, "current": head == ref.revision_id,
            "source": {"commitSeq": str(row["commit_seq"]), "principalId": row["principal_id"]}, "record": record}


def _heads(store, kind, limit, truncated, as_of):
    rows = store.conn.execute(
        "SELECT r.object_id, r.revision_id, r.digest, r.payload_json"
        " FROM head_history h JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
        " AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
        " WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'"
        " AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j"
        " WHERE (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)"
        " AND j.commit_seq<=?) ORDER BY h.commit_seq DESC, r.object_id LIMIT ?",
        (store.project_id, kind, as_of, limit + 1),
    ).fetchall()
    if len(rows) > limit:
        truncated.add(kind)
    return [{"id": row[0], "ref": _reference(store, kind, row), **json.loads(row[3])} for row in rows[:limit]]


def _versions(store, labels, truncated, as_of):
    rows = store.conn.execute(
        "SELECT r.object_id, r.revision_id, r.digest, r.type, r.revision_id=h.revision_id,"
        " CASE WHEN r.type=? THEN json_extract(r.payload_json, '$.name')"
        " WHEN r.type IN (?, ?) THEN json_extract(r.payload_json, '$.title') END,"
        " CASE WHEN r.type=? THEN json_extract(r.payload_json, '$.kind') END,"
        " CASE WHEN r.type=? THEN json_extract(r.payload_json, '$.moduleId') END"
        " FROM revision r JOIN head_history h ON h.project_id=r.project_id AND h.type=r.type"
        " AND h.object_id=r.object_id AND h.pointer_name='current'"
        " WHERE r.project_id=? AND (r.type IN (?, ?, ?) OR (r.type=? AND r.object_id=?))"
        " AND r.commit_seq<=? AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j"
        " WHERE (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)"
        " AND j.commit_seq<=?) ORDER BY r.commit_seq DESC, r.ordinal DESC, r.type, r.object_id LIMIT 81",
        (PRESENTATION, REQUIREMENT, DOCUMENT, DOCUMENT, DOCUMENT, store.project_id,
         MODULE, PRESENTATION, DOCUMENT, REQUIREMENT, BASIS_ID, as_of, as_of),
    ).fetchall()
    if len(rows) > 80:
        truncated.add("versions")
    kinds = {REQUIREMENT: "requirement", MODULE: "module", PRESENTATION: "module-presentation"}
    versions = []
    for row in rows[:80]:
        item = {"id": "-".join((row[3], row[0], row[1])), "ref": _reference(store, row[3], row),
                "title": row[5] or labels.get(row[0], row[0]), "current": bool(row[4])}
        if row[3] == DOCUMENT:
            item.update({"type": "module-requirement" if row[6] == "requirement" else row[6],
                         "kind": row[6], "moduleId": row[7], "source": "project-document"})
        else:
            item["type"] = kinds[row[3]]
        versions.append(item)
    return versions


def _read_current(store, kind, object_id, as_of):
    head = store.get_head(kind, object_id, "current", as_of_seq=as_of)
    if head is None:
        return None
    ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
    row = store.get_revision(ref, as_of_seq=as_of)
    if row is None:
        return None
    return {"id": object_id, "ref": {**ref.to_dict(), "digest": row["digest"]}, **row["payload"]}


def project_work_continuations(store, items, as_of):
    """Attach the exact relation for either end, even when the other end is outside this page."""
    rows = {item["id"]: item for item in items}
    def local_work(pin):
        return (isinstance(pin, dict) and pin.get("project_id") == store.project_id and pin.get("object_type") == WORK
                and all(isinstance(pin.get(key), str) and pin[key] for key in ("object_id", "revision_id", "digest")))

    predecessors = {}
    for work_id, row in rows.items():
        row.pop("continuation", None)
        origin = row.pop("continuedFrom", None)
        if isinstance(origin, dict) and local_work(origin.get("workRef")):
            predecessors[work_id] = origin["workRef"]
    ids = set(rows) | {pin["object_id"] for pin in predecessors.values()}
    if not ids:
        return
    placeholders = ",".join("?" for _ in ids)
    relations = store.conn.execute(
        "SELECT r.object_id,r.revision_id,r.digest,r.payload_json FROM revision r"
        f" WHERE r.project_id=? AND r.type=? AND r.object_id IN ({placeholders}) AND r.revision_id=("
        " SELECT h.revision_id FROM head_history h WHERE (h.project_id,h.type,h.object_id)=(r.project_id,r.type,r.object_id)"
        " AND h.pointer_name='current' AND h.commit_seq<=? ORDER BY h.commit_seq DESC LIMIT 1)",
        (store.project_id, WORK_CONTINUATION, *ids, as_of),
    )
    for record in relations:
        body = json.loads(record[3])
        source, successor = body.get("workRef"), body.get("successorRef")
        if not local_work(source) or not local_work(successor) or source["object_id"] != record[0]:
            continue
        relation_ref = _reference(store, WORK_CONTINUATION, record)
        if record[0] in rows:
            rows[record[0]]["continuation"] = {"successorRef": successor, "relationRef": relation_ref}
        successor_id = successor["object_id"]
        if predecessors.get(successor_id) == source:
            rows[successor_id]["continuedFrom"] = {"workRef": source, "relationRef": relation_ref}


def read_project_workbench(store, as_of, current_conversation=None):
    """Read current projections at the watermark selected in the host's transaction."""
    truncated = set()
    requirement = _read_current(store, REQUIREMENT, BASIS_ID, as_of)
    draft = _read_current(store, BASIS_DRAFT, BASIS_ID, as_of)
    intake = _read_current(store, INTAKE, BASIS_ID, as_of)
    if draft:
        draft["state"] = ("adopted" if requirement and requirement.get("adoptedDraftRef") == draft["ref"] else "draft")
    labels = {requirement["id"]: requirement["title"]} if requirement else {}
    documents = ([{"id": "project", "ref": requirement["ref"], "title": requirement["title"],
                   "scope": "project", "moduleId": None, "summary": requirement["goal"],
                   "kind": "requirement", "source": "business-requirement"}] if requirement else [])
    documents.extend(read_saved_documents(store, as_of, truncated))
    modules = []
    module_ids = module_display_ids(store, 101, as_of=as_of)
    if len(module_ids) > 100:
        truncated.add("businessModules")
    for position, module_id in enumerate(module_ids[:100]):
        semantic = _read_current(store, MODULE, module_id, as_of)
        display = _read_current(store, PRESENTATION, module_id, as_of)
        if semantic is None or display is None:
            truncated.add("businessModules")
            continue
        module = {**semantic, "name": display["name"], "parentId": display["parentId"],
                  "archived": display.get("archived", False), "order": position,
                  "semanticRef": semantic["ref"], "presentationRef": display["ref"]}
        modules.append(module)
        labels[module["id"]] = module["name"]
        documents.append({"id": module["id"], "ref": module["ref"], "title": module["name"],
                          "scope": "module", "moduleId": module["id"], "summary": module["responsibility"][:400],
                          "kind": "module-definition", "source": "business-module"})

    current_binding = _read_current(store, NATIVE_BINDING, current_conversation, as_of) if current_conversation else None
    primary_work = _read_current(store, WORK, current_binding["workId"], as_of) if current_binding else None
    work_rows = _heads(store, WORK, 50, truncated, as_of)
    if primary_work:
        work_rows = [primary_work, *[row for row in work_rows if row["id"] != primary_work["id"]]][:50]
    works = {row["id"]: {**row, "sources": [], "outcomes": [], "boundSessions": []} for row in work_rows}
    project_work_continuations(store, works.values(), as_of)
    for work in works.values():
        preparation_head = store.get_head(FORMAL_PREPARATION, work["id"], "current", as_of_seq=as_of)
        if preparation_head is not None:
            pin = ObjectRef(store.project_id, FORMAL_PREPARATION, work["id"], preparation_head["revision_id"])
            row = store.get_revision(pin)
            work["formalPreparation"] = {"ref": {**pin.to_dict(), "digest": row["digest"]}, **row["payload"]}
        binding_head = store.get_head(FORMAL_BINDING, work["id"], "current", as_of_seq=as_of)
        if binding_head is not None:
            pin = ObjectRef(store.project_id, FORMAL_BINDING, work["id"], binding_head["revision_id"])
            binding = store.get_revision(pin)
            original_task = binding["payload"]["taskRef"]
            task_head = store.get_head("task", original_task["object_id"], "current", as_of_seq=as_of)
            work["formalBinding"] = {"ref": {**pin.to_dict(), "digest": binding["digest"]},
                                     "taskRef": original_task, "phase": "unknown"}
            if task_head is not None:
                task = ObjectRef(store.project_id, "task", original_task["object_id"], task_head["revision_id"])
                row = store.get_revision(task)
                work["formalBinding"].update({"taskRef": {**task.to_dict(), "digest": row["digest"]},
                                              "phase": row["payload"]["phase"]})
    for item in _heads(store, SOURCE, 100, truncated, as_of):
        if item["workId"] in works:
            works[item["workId"]]["sources"].append(item)
    for item in _heads(store, OUTCOME, 100, truncated, as_of):
        if item["workId"] in works:
            works[item["workId"]]["outcomes"].append(item)
    bindings = _heads(store, NATIVE_BINDING, 150, truncated, as_of)
    if current_binding and all(item["id"] != current_binding["id"] for item in bindings):
        bindings.append(current_binding)
    for item in bindings:
        if item["workId"] in works:
            works[item["workId"]]["boundSessions"].append({"sessionId": item["sessionId"], "ref": item["ref"]})

    impacts = []
    if requirement:
        decisions = {row["id"]: row for row in _heads(store, IMPACT_DECISION, 150, truncated, as_of)}
        for kind, items, field in [("module", modules, "requirementRef"), ("work", works.values(), "basisRef")]:
            for item in items:
                basis = item.get(field)
                if basis is not None and basis != requirement["ref"]:
                    decision_id = "impact-" + sha256_digest([item["ref"], requirement["ref"]])
                    impacts.append({"kind": kind, "id": item["id"], "ref": item["ref"], "basisRef": basis,
                                    "currentBasisRef": requirement["ref"], "decision": decisions.get(decision_id),
                                    "reason": "当前需求已更新，原依据仍可查。"})
                fixed = (item.get("documentRefs") or {}).get("projectRequirementRef")
                if kind == "work" and fixed and fixed not in (basis, requirement["ref"]):
                    key = "impact-" + sha256_digest([item["ref"], requirement["ref"], fixed])
                    impacts.append({"kind": "work-input", "id": item["id"], "ref": item["ref"], "basisRef": fixed,
                                    "currentBasisRef": requirement["ref"], "decision": decisions.get(key),
                                    "reason": "工作实际继承的需求与项目现行版本不同。"})

    mutations = ("publish-basis", "save-basis-intake", "save-basis-draft", "save-business-module", SAVE_DOCUMENT, REBASE_MODULE,
                 PATCH_MODULE, "decide-business-impact", "assign-work-deliverable", "update-work-deliverable",
                 "create-work", CONTINUE_WORK, "bind-work-conversation", "attach-work-source", "confirm-work-result", "end-work",
                 "operation-status", *sorted(NATIVE_INTENT_ACTIONS))
    capabilities = {name: {"state": "available", "reason": ""} for name in mutations}
    capabilities["send"] = {"state": "unavailable", "reason": "当前宿主须由用户在原生会话发送。"}
    capabilities["start-collaboration"] = {"state": "unavailable", "reason": "使用现有受管协作入口。"}
    capabilities["read-record"] = {"state": "available", "reason": ""}
    view = {"schema": "project-continuity/1", "projectId": store.project_id, "storeId": store.store_id,
            "asOf": str(as_of), "requirement": requirement, "requirementDraft": draft, "intake": intake,
            "businessModules": modules,
            "moduleProposalDecisions": [item["id"] for item in
                                        _heads(store, MODULE_PROPOSAL_DECISION, 160, truncated, as_of)],
            "works": list(works.values()), "documents": documents, "versions": _versions(store, labels, truncated, as_of),
            "impacts": impacts, "coverage": {}, "capabilities": capabilities}
    binding_revision = store.head_as_of(BINDING, BINDING_ID, "current", as_of)
    if binding_revision:
        row = store.conn.execute(
            "SELECT json_extract(payload_json,'$.project'),json_extract(payload_json,'$.structure'),"
            "json_extract(payload_json,'$.manifestPath') FROM revision"
            " WHERE project_id=? AND type=? AND object_id=? AND revision_id=?",
            (store.project_id, BINDING, BINDING_ID, binding_revision),
        ).fetchone()
        if row:
            view["portableProject"] = {"id": row[0], "structureId": row[1], "manifestPath": row[2]}
    view["combination"] = read_combination_view(store, as_of)
    bounded_lists = ("documents", "versions", "impacts", "works", "businessModules")
    while len(json.dumps(view, ensure_ascii=True)) > 240_000:
        field = max(bounded_lists, key=lambda name: len(json.dumps(view[name], ensure_ascii=True)))
        rows = view[field]
        if not rows:
            break
        del rows[len(rows) // 2:]
        truncated.add(field)
    view["coverage"]["truncated"] = sorted(truncated)
    return view
