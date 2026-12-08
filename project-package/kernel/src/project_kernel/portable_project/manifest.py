"""Interchange schema, source verification and read-only history traversal."""

from __future__ import annotations

import re
from collections.abc import Iterator
from pathlib import Path

from .files import (
    MAX_TEXT,
    STATE,
    FileIssue,
    aliases,
    detect_document,
    digest,
    normalized_name,
    relative,
    unique_json,
)

FORMAT = "xiaobai-project/1"
DIGEST = re.compile(r"[a-f0-9]{64}")
HISTORY_PATH = re.compile(r"\.xiaobai/project-import/[a-f0-9]{24}/history/([a-f0-9]{64})\.json")
IDENTIFIER = re.compile(r"[A-Za-z0-9_.-]{1,128}")
MAX_HISTORY = 128
MAX_QUOTE = 1200


def object_value(value: object) -> dict:
    if not isinstance(value, dict):
        raise FileIssue("object_required")
    return value


def list_value(value: object, limit: int = 2048) -> list:
    if not isinstance(value, list) or len(value) > limit:
        raise FileIssue("invalid_list")
    return value


def identifier(value: object) -> str:
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value) or value in {".", ".."}:
        raise FileIssue("invalid_identifier")
    return value


def field_text(value: object, limit: int = 240) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\x00" in value:
        raise FileIssue("invalid_text")
    return value.strip()


def document_ref(value: object, *, require_digest: bool = True, internal: bool = False) -> dict:
    entry = object_value(value)
    result = {"path": relative(entry.get("path"), internal=internal)}
    if "locator" in entry:
        result["locator"] = field_text(entry["locator"], 1000)
    fields = [field for field in ("textSha256", "byteSha256") if field in entry]
    if len(fields) > 1 or (require_digest and not fields):
        raise FileIssue("invalid_document_digest", result["path"])
    if fields:
        field = fields[0]
        value = entry[field]
        if not isinstance(value, str) or not DIGEST.fullmatch(value):
            raise FileIssue("invalid_document_digest", result["path"])
        result[field] = value
    return result


def pin_document(root: Path, value: object) -> dict:
    ref = document_ref(value, require_digest=False)
    actual = detect_document(root, ref)
    if actual["status"] == "changed":
        raise FileIssue("document_changed", ref["path"], "reinspect")
    if not actual.get("byteSha256"):
        raise FileIssue(f"document_{actual['status']}", ref["path"], "select-readable-source")
    if "textSha256" in ref or "byteSha256" in ref:
        return ref
    field = "textSha256" if "textSha256" in actual else "byteSha256"
    return {**ref, field: actual[field]}


def namespace(manifest_path: str) -> str:
    return f"{STATE}/{digest(normalized_name(manifest_path).encode())[:24]}"


def archive_path(manifest_path: str, structure_id: str) -> str:
    return f"{namespace(manifest_path)}/history/{digest(structure_id.encode())}.json"


def managed_archive(path: str, structure_id: str | None = None) -> bool:
    match = HISTORY_PATH.fullmatch(path)
    return match is not None and (structure_id is None or match[1] == digest(structure_id.encode()))


def _source(value: object) -> dict:
    entry = object_value(value)
    basis = entry.get("basis")
    if basis not in ("declared", "confirmed"):
        raise FileIssue("invalid_source_basis")
    source = {"doc": document_ref(entry.get("doc")), "basis": basis}
    if "record" in entry:
        source["record"] = document_ref(entry["record"])
    if "quote" in entry:
        source["quote"] = field_text(entry["quote"], MAX_QUOTE).replace("\r\n", "\n")
    return source


def _object(value: object, issues: list[dict], *, kind: str) -> dict:
    entry = object_value(value)
    result = {"id": identifier(entry.get("id")), "name": field_text(entry.get("name"))}
    if "description" in entry:
        result["description"] = field_text(entry["description"], 32_000)
    if "doc" in entry:
        try:
            result["doc"] = document_ref(entry["doc"])
        except FileIssue as exc:
            issues.append({**exc.issue, "id": result["id"], "kind": kind})
    if "sources" in entry:
        result["sources"] = []
        try:
            source_entries = list_value(entry["sources"])
        except FileIssue as exc:
            issues.append({**exc.issue, "id": result["id"], "kind": kind, "field": "sources"})
            source_entries = []
        for source in source_entries:
            try:
                result["sources"].append(_source(source))
            except FileIssue as exc:
                issues.append({**exc.issue, "id": result["id"], "kind": kind})
    return result


def parse_manifest(raw: bytes) -> tuple[dict, list[dict]]:
    try:
        entry = object_value(unique_json(raw))
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise FileIssue("manifest_invalid", action="inspect-original") from exc
    if entry.get("format") != FORMAT:
        raise FileIssue("manifest_format_unsupported", action="use-compatible-reader")
    issues = []
    structure = object_value(entry.get("structure"))
    previous = structure.get("previous")
    if previous is not None:
        try:
            before = object_value(previous)
            prev_ref = document_ref(before.get("manifest"), internal=True)
            if "byteSha256" not in prev_ref:
                raise FileIssue("history_requires_byte_digest")
            previous = {"id": identifier(before.get("id")), "manifest": prev_ref}
        except FileIssue as exc:
            issues.append({**exc.issue, "kind": "history"})
            previous = None
    project = _object(entry.get("project"), issues, kind="project")
    modules = []
    seen = set()
    for module in list_value(entry.get("modules")):
        try:
            item = _object(module, issues, kind="module")
            if item["id"] in seen:
                issues.append(
                    {"code": "duplicate_module_id", "id": item["id"], "action": "repair-manifest"}
                )
                continue
            seen.add(item["id"])
            item["parentId"] = None
            if module.get("parentId") is not None:
                try:
                    item["parentId"] = identifier(module["parentId"])
                except FileIssue as exc:
                    issues.append({**exc.issue, "id": item["id"], "kind": "parentId"})
            item["dependsOn"] = []
            try:
                dependencies = list_value(module.get("dependsOn", []))
            except FileIssue as exc:
                issues.append({**exc.issue, "id": item["id"], "kind": "dependsOn"})
                dependencies = []
            for value in dependencies:
                try:
                    dependency = object_value(value)
                    item["dependsOn"].append(
                        {
                            "module": identifier(dependency.get("module")),
                            "source": document_ref(dependency.get("source")),
                        }
                    )
                except FileIssue as exc:
                    issues.append({**exc.issue, "id": item["id"], "kind": "dependsOn"})
            if module.get("archived") is True:
                item["archived"] = True
            elif "archived" in module and module["archived"] is not False:
                issues.append(
                    {
                        "code": "invalid_archived_value",
                        "id": item["id"],
                        "action": "repair-manifest",
                    }
                )
            modules.append(item)
        except FileIssue as exc:
            issues.append({**exc.issue, "kind": "module", "index": len(modules)})
    issues.extend(relation_issues(modules))
    return {
        "format": FORMAT,
        "structure": {"id": identifier(structure.get("id")), "previous": previous},
        "project": project,
        "modules": modules,
    }, issues


def relation_issues(modules: list[dict]) -> list[dict]:
    parents = {item["id"]: item.get("parentId") for item in modules}
    issues = []
    for module in modules:
        module_id = module["id"]
        parent = module.get("parentId")
        if parent is not None and parent not in parents:
            issues.append(
                {
                    "code": "missing_parent",
                    "id": module_id,
                    "targetId": parent,
                    "action": "repair-manifest",
                }
            )
        visited = {module_id}
        while parent is not None and parent in parents:
            if parent in visited:
                issues.append(
                    {
                        "code": "parent_cycle",
                        "id": module_id,
                        "targetId": parent,
                        "action": "repair-manifest",
                    }
                )
                break
            visited.add(parent)
            parent = parents[parent]
        for dependency in module.get("dependsOn", []):
            if dependency["module"] not in parents:
                issues.append(
                    {
                        "code": "missing_dependency",
                        "id": module_id,
                        "targetId": dependency["module"],
                        "action": "repair-manifest",
                    }
                )
    return issues


def references(manifest: dict) -> Iterator[tuple[str, str, dict]]:
    for entry in [manifest["project"], *manifest["modules"]]:
        if "doc" in entry:
            yield entry["id"], "doc", entry["doc"]
        for source in entry.get("sources", []):
            yield entry["id"], "source", source["doc"]
            if "record" in source:
                yield entry["id"], "confirmation", source["record"]
        for relation in entry.get("dependsOn", []):
            yield entry["id"], "dependency", relation["source"]


def report_documents(root: Path, manifest: dict) -> tuple[list[dict], list[dict]]:
    documents, issues, seen = [], [], set()
    refs = list(references(manifest))
    conflicts = aliases(ref["path"] for _, _, ref in refs)
    for owner, role, ref in refs:
        key = (ref["path"], ref.get("locator"), ref.get("textSha256"), ref.get("byteSha256"))
        if key in seen:
            continue
        seen.add(key)
        if ref["path"] in conflicts:
            doc = {"path": ref["path"], "status": "invalid", "format": "file"}
            issues.append(
                {
                    "code": "path_alias_conflict",
                    "path": ref["path"],
                    "relatedPaths": conflicts[ref["path"]],
                    "action": "rename-original",
                }
            )
        else:
            doc = detect_document(root, ref)
            if doc.get("issue"):
                issues.append(doc["issue"])
        documents.append({**doc, "reference": ref})
        if doc["status"] != "readable":
            issues.append(
                {
                    "code": f"document_{doc['status']}",
                    "id": owner,
                    "kind": role,
                    "path": ref["path"],
                    "action": "review-original",
                }
            )
    return documents, issues


def history(root: Path, current: dict, reader) -> tuple[dict[str, dict], list[dict]]:
    # Check each raw link before treating its structure ID as an ancestor.
    project_id = current["project"]["id"]
    visited = {current["structure"]["id"]}
    previous = current["structure"]["previous"]
    entries, issues = {}, []
    while previous and len(entries) < MAX_HISTORY:
        ref = previous["manifest"]
        try:
            managed = managed_archive(ref["path"], previous["id"])
            raw = reader(root, ref["path"], MAX_TEXT, internal=managed)
            if digest(raw) != ref["byteSha256"]:
                raise FileIssue("history_digest_changed")
            entry, warnings = parse_manifest(raw)
            if (
                entry["project"]["id"] != project_id
                or entry["structure"]["id"] != previous["id"]
                or previous["id"] in visited
            ):
                raise FileIssue("history_identity_conflict")
            if any(warning.get("kind") == "history" for warning in warnings):
                raise FileIssue("history_reference_invalid")
        except (FileIssue, OSError) as exc:
            code = exc.issue["code"] if isinstance(exc, FileIssue) else "history_missing"
            issues.append(
                {
                    "code": code,
                    "id": previous["id"],
                    "path": ref["path"],
                    "action": "provide-history",
                }
            )
            break
        entries[previous["id"]] = entry
        visited.add(previous["id"])
        previous = entry["structure"]["previous"]
    if previous and len(entries) == MAX_HISTORY:
        issues.append(
            {"code": "history_limit", "id": previous["id"], "action": "use-intermediate-version"}
        )
    return entries, issues
