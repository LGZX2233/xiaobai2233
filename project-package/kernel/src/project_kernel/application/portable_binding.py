"""Connect a confirmed portable structure to the business modules of one Store."""

from __future__ import annotations

import re
from uuid import uuid4

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..data.store.uow import UnitOfWork
from .project_workbench import CAPABILITY, MODULE, PRESENTATION, ProjectWorkbenchService, _text
from .security import require_scope

BINDING = "portable_project_binding"
BINDING_ID = "imported-project"


class BindingConflict(ValueError):
    """The project files and Store can still be used separately."""


class _AlreadyBound(Exception):
    """Another authenticated writer finished the identical import first."""


def result(status, message=None, module_map=None):
    return {"status": status, "moduleMap": module_map or {},
            "issues": [{"message": message}] if message else []}


def _head(store, kind, object_id):
    head = store.get_head(kind, object_id, "current")
    if head:
        ref = ObjectRef(store.project_id, kind, object_id, head["revision_id"])
        return ref, store.get_revision(ref), str(head["head_version"])
    return None


def _document(ref):
    if not isinstance(ref, dict):
        return None
    return {k: ref[k] for k in ("path", "textSha256", "byteSha256", "locator") if k in ref}


def _snapshot(raw):
    project_id = _text(raw["project"]["id"], 200)
    structure_id = _text(raw["structure"]["id"], 200)
    modules = {}
    for row in raw["modules"]:
        key = _text(row["id"], 200)
        if key in modules or type(row.get("archived", False)) is not bool:
            raise ValueError("invalid module identity or state")
        sources = [{"doc": _document(s["doc"]), "basis": s.get("basis"), "record": _document(s.get("record"))}
                   for s in row.get("sources", [])]
        relations = [{"module": r["module"], "source": _document(r.get("source"))} for r in row.get("dependsOn", [])]
        modules[key] = {
            "name": _text(row["name"], 240), "parent": row.get("parentId"), "archived": row.get("archived", False),
            "description": _text(row["description"], 32000) if row.get("description") else None,
            "doc": _document(row.get("doc")), "sources": sources, "relations": relations,
        }
    if any(m["parent"] is not None and m["parent"] not in modules for m in modules.values()):
        raise BindingConflict("部分模块的上级未能核对，请先检查工程清单。")
    return project_id, structure_id, modules


def _mapped(prior, modules):
    return {key: row["local"] for key, row in prior.get("members", {}).items() if key in modules}


def _compare(prior, project_id, structure_id, fingerprint, modules):
    if not prior:
        return result("unbound")
    if prior["project"] != project_id:
        return result("conflict", "该工作库已关联另一份工程。请核对当前目录与目标工作库。")
    if prior["structure"] != structure_id:
        return result("stale", "工程已切换结构版本，可核对后更新工作区关联。", _mapped(prior, modules))
    if prior["digest"] != fingerprint:
        return result("conflict", "同一结构版本对应不同内容，请核对工程版本。")
    return result("bound", module_map=_mapped(prior, modules))


def _summary(value, limit):
    return value if len(value) <= limit else value[:limit-1].rstrip() + "…"


def _merge(target, field, requested, previous, name):
    if previous == requested:
        return
    if target.get(field) not in (previous, requested):
        raise BindingConflict(f"「{name}」的工程记录与工作区均已修改，请先核对两处内容。")
    target[field] = requested


def bind_project(store, scope, raw, *, apply=False):
    """Use only the core's readback for the authenticated root. A read never creates modules."""
    require_scope(store, scope, CAPABILITY if apply else "project.read")
    if raw.get("bindable") is not True:
        return result("conflict", "当前工程结构尚未核对完整，原文与历史版本仍可阅读。")
    project_id, structure_id, modules = _snapshot(raw)
    project = raw["project"]
    fingerprint = sha256_digest({"project": {k: project[k] for k in ("id", "name", "doc", "description", "sources") if k in project},
                                 "modules": modules, "previous": raw["structure"].get("previous")})
    current = _head(store, BINDING, BINDING_ID)
    prior = current[1]["payload"] if current else {}
    state = _compare(prior, project_id, structure_id, fingerprint, modules)
    if not apply or state["status"] in {"bound", "conflict"}:
        return state
    manifest_digest = raw.get("manifestSha256")
    if not isinstance(manifest_digest, str) or not re.fullmatch("[0-9a-f]{64}", manifest_digest):
        return result("error", "请重开工程以核对已保存清单的摘要。")
    service = ProjectWorkbenchService(store, scope, None, None)
    ancestors = raw.get("ancestorDigests") or {}
    excerpts = {item["id"]: item["summary"] for item in raw["modules"]
                if isinstance(item.get("summary"), str) and item["summary"].strip() and item.get("summarySource") == item.get("doc")}

    def write(handles):
        current = service._current(BINDING, BINDING_ID)
        prior = current[1]["payload"] if current else {}
        if prior and prior["project"] == project_id and prior["structure"] == structure_id:
            if prior["digest"] == fingerprint:
                raise _AlreadyBound
            raise BindingConflict("同一结构版本已有不同的关联记录，请核对工程清单。")
        if prior and (prior["project"] != project_id or ancestors.get(prior["structure"]) != prior["manifestSha256"]):
            raise BindingConflict("当前工作库关联了另一工程或另一版结构。请核对可追溯的前版清单。")
        members = dict(prior.get("members", {}))
        for key in modules:
            if key not in members:
                members[key] = {"local": f"bm_{uuid4().hex}"}

        for position, (key, row) in enumerate(modules.items()):
            local = members[key]["local"]
            module = service._current(MODULE, local)
            display = service._current(PRESENTATION, local)
            old = members[key].get("fields")
            if (module is None) != (display is None) or (module is None) != (old is None):
                raise BindingConflict("已有模块的工作区记录不完整，请先核对模块。")
            previous_source = module[1]["payload"].get("portableSource", {}) if module else {}
            excerpt = excerpts.get(key)
            if not excerpt and previous_source.get("doc") == row["doc"]:
                excerpt = previous_source.get("summary")
            responsibility = row["description"] or excerpt or "职责待确认"
            desired = {"name": _summary(row["name"], 160), "archived": row["archived"],
                       "parentId": members[row["parent"]]["local"] if row["parent"] is not None else None,
                       "responsibility": _summary(responsibility, 2400)}
            source = {"projectId": project_id, "moduleId": key, "doc": row["doc"],
                      "sources": row["sources"], "dependsOn": row["relations"]}
            if desired["name"] != row["name"]:
                source["fullName"] = row["name"]
            if excerpt:
                source["summary"] = excerpt
            if row["description"] and desired["responsibility"] != row["description"]:
                source["fullDescription"] = row["description"]
            if module is None:
                definition = {"responsibility": desired["responsibility"], "dependencies": [], "requirementRef": None}
                presentation = {k: desired[k] for k in ("name", "parentId", "archived")}
                presentation["order"] = [handles.records.commit_seq, position]
            else:
                definition = dict(module[1]["payload"])
                presentation = dict(display[1]["payload"])
                for field, value in desired.items():
                    target = definition if field == "responsibility" else presentation
                    _merge(target, field, value, old[field], row["name"])
            if old != desired or {k: v for k, v in previous_source.items() if k != "structureId"} != source:
                definition["portableSource"] = {**source, "structureId": structure_id}
            service._save(handles, MODULE, local, definition, module)
            service._save(handles, PRESENTATION, local, presentation, display)
            members[key] = {"local": local, "fields": desired}

        # Validate the resulting local hierarchy, including branches edited in this host.
        service._check_module_graphs([members[key]["local"] for key in modules])
        bound = service._save(handles, BINDING, BINDING_ID,
                              {"project": project_id, "structure": structure_id, "digest": fingerprint,
                               "manifestSha256": manifest_digest, "manifestPath": raw.get("manifestPath", "xiaobai.project.json"),
                               "members": members}, current)
        handles.outcome.object_refs = (bound,)
        handles.audit("workbench.bind-portable-project", {"structure": structure_id}, object_refs=[bound.to_dict()])

    key = "import-" + sha256_digest([project_id, structure_id, fingerprint])
    try:
        receipt = UnitOfWork(store, CommandContext(scope, key, key, fingerprint), "workbench.bind-portable-project").execute(write)
        if receipt.status != "committed":
            return result("conflict", "工作区未能采用这份结构。请核对模块之间的归属。")
    except _AlreadyBound:
        pass
    except BindingConflict as error:
        return result("conflict", str(error))
    latest = _head(store, BINDING, BINDING_ID)[1]["payload"]
    return _compare(latest, project_id, structure_id, fingerprint, modules)
