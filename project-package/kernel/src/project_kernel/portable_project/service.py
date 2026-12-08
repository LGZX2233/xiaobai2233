"""Read-only import previews and confirmed project-file publication."""

from __future__ import annotations

import base64
import uuid
import zlib
from pathlib import Path

from .analysis import source_quote, verify_analysis, verify_quote
from .files import (
    DEFAULT_MANIFEST,
    MAX_HASH,
    MAX_TEXT,
    FileIssue,
    aliases,
    atomic_write,
    detect_document,
    digest,
    discover,
    json_bytes,
    normalized_name,
    normalized_text,
    project_lock,
    read_bytes,
    relative,
    selected_root,
    unique_json,
)
from .manifest import (
    FORMAT,
    archive_path,
    document_ref,
    field_text,
    history,
    identifier,
    list_value,
    managed_archive,
    namespace,
    object_value,
    parse_manifest,
    pin_document,
    references,
    relation_issues,
    report_documents,
)

REGISTRIES = ("project-package/docs/modules/registry.json", "docs/modules/registry.json")
MAX_SNAPSHOT = 6 * 1024 * 1024


def _summary(lines: list[str]) -> str:
    paragraph = []
    for line in lines:
        line = line.strip()
        is_prose = (
            line and line[0] not in "#|->*`<~" and not line.startswith(("版本：", "更新："))
        )
        if not is_prose:
            if paragraph:
                break
            continue
        paragraph.append(line)
    return " ".join(paragraph)


def response(status: str, issues: list[dict] | None = None, **data) -> dict:
    return {"status": status, "items": data.get("modules", []), "issues": issues or [], **data}


def _read_manifest(root: Path, path: str) -> tuple[bytes | None, dict | None, list[dict]]:
    try:
        raw = read_bytes(root, path, MAX_TEXT)
    except FileNotFoundError:
        return None, None, []
    try:
        value, issues = parse_manifest(raw)
        return raw, value, issues
    except FileIssue as exc:
        return raw, None, [{**exc.issue, "path": path}]


def _open(root: Path, path: str, structure_id: str | None = None) -> dict:
    raw, value, issues = _read_manifest(root, path)
    if value is None:
        return response(
            "missing" if raw is None else "conflict", issues, manifestPath=path, bindable=False
        )
    entries, history_issues = history(root, value, read_bytes)
    pins = {}
    previous = value["structure"]["previous"]
    for item in entries.values():
        pins[previous["id"]] = previous["manifest"]["byteSha256"]
        previous = item["structure"]["previous"]
    manifest_sha = digest(raw)
    bindable = not any(issue.get("kind") != "history" for issue in issues)
    issues.extend(history_issues)
    current_id = value["structure"]["id"]
    ancestors = list(entries)
    if structure_id and structure_id != current_id:
        if structure_id not in entries:
            return response(
                "missing",
                [
                    *issues,
                    {
                        "code": "structure_unavailable",
                        "id": structure_id,
                        "action": "provide-history",
                    },
                ],
                manifestPath=path,
                bindable=False,
            )
        value = entries[structure_id]
        manifest_sha = pins[structure_id]
        bindable = False
        ancestors = ancestors[ancestors.index(structure_id) + 1 :]
    documents, doc_issues = report_documents(root, value)
    issues.extend(doc_issues)
    value = {**value, "modules": _with_summaries(root, value["modules"], documents)}
    return response(
        "partial" if issues else "opened",
        issues,
        **value,
        documents=documents,
        ancestorIds=ancestors,
        ancestorDigests={item: pins[item] for item in ancestors},
        manifestSha256=manifest_sha,
        currentStructureId=current_id,
        manifestPath=path,
        bindable=bindable,
    )


def _candidates_from_registry(root: Path) -> tuple[list[dict], str | None]:
    for path in REGISTRIES:
        try:
            registry = object_value(unique_json(read_bytes(root, path, MAX_TEXT)))
            nodes = list_value(registry.get("nodes"))
            directory = path.rsplit("/", 1)[0]
            source = {"path": path}
            candidates = []
            for value in nodes:
                node = object_value(value)
                module_id = identifier(node.get("node_id"))
                doc = {"path": relative(f"{directory}/{relative(node.get('document'))}")}
                lines = detect_document(root, doc, body=True).get("text", "").splitlines()
                name = next(
                    (line[2:].strip() for line in lines if line.startswith("# ")), module_id
                )
                candidates.append(
                    {
                        "candidateId": module_id,
                        "proposedId": module_id,
                        "name": name,
                        "doc": doc,
                        "summary": _summary(lines),
                        "summarySource": doc,
                        "parentCandidateId": node.get("navigation_parent"),
                        "dependsOn": [
                            {"candidateId": identifier(target), "source": source}
                            for target in list_value(node.get("depends_on", []))
                        ],
                        "sources": [{"doc": source, "basis": "declared"}],
                        "basis": "declared",
                    }
                )
            if candidates and len({item["candidateId"] for item in candidates}) == len(candidates):
                return candidates, path
        except (OSError, ValueError, RecursionError):
            continue
    return [], None


def _with_summaries(root: Path, modules: list[dict], documents: list[dict]) -> list[dict]:
    declarations = {
        entry["path"]
        for entry in documents
        if entry["status"] == "readable"
        and entry["format"] == "text"
        and entry.get("sizeBytes", MAX_TEXT + 1) <= MAX_TEXT
    }
    cache = {}
    enriched = []
    for item in modules:
        ref = item.get("doc")
        if item.get("description") or not ref or ref["path"] not in declarations:
            enriched.append(item)
            continue
        name = ref["path"]
        if name not in cache:
            current = detect_document(root, ref, body=True)
            cache[name] = (
                _summary(current.get("text", "").splitlines())
                if current["status"] == "readable"
                else ""
            )
        summary = cache[name]
        enriched.append({**item, "summary": summary, "summarySource": ref} if summary else item)
    return enriched


def _inventory(
    root: Path,
    path: str,
    candidates: list[dict],
    supplied: list[dict],
    value: dict | None,
    registry_path: str | None = None,
) -> tuple[list[dict], list[dict]]:
    recorded_registry = value and any(
        source["basis"] == "declared" and source["doc"]["path"] in REGISTRIES
        for item in value["modules"]
        for source in item.get("sources", [])
    )
    documents, issues = discover(
        root, path, top_level_only=bool(registry_path or recorded_registry)
    )
    found = {entry["path"]: entry for entry in documents}
    declared = [document_ref(ref, require_digest=False) for ref in supplied]
    for candidate in candidates:
        if candidate.get("doc"):
            declared.append(candidate["doc"])
        declared.extend(source["doc"] for source in candidate.get("sources", []))
        declared.extend(
            source["record"] for source in candidate.get("sources", []) if "record" in source
        )
        declared.extend(dependency["source"] for dependency in candidate.get("dependsOn", []))
    if value:
        declared.extend(ref for _, _, ref in references(value))
    declared = [ref for ref in declared if normalized_name(ref["path"]) != normalized_name(path)]
    explicit_names = {ref["path"] for ref in declared}
    discovered_names = {normalized_name(name): name for name in found}
    for ref in declared:
        doc = detect_document(root, ref)
        logical = ref["path"]
        physical = discovered_names.get(normalized_name(logical))
        if (
            physical
            and physical != logical
            and physical not in explicit_names
            and doc.get("byteSha256")
        ):
            found.pop(physical, None)
        prior = found.get(logical)
        if (
            prior is None
            or doc["status"] == "changed"
            or prior["status"] != "changed"
            and "textSha256" in ref
        ):
            found[logical] = doc
    for name, conflicting in aliases(found).items():
        issues.append(
            {
                "code": "path_alias_conflict",
                "path": name,
                "relatedPaths": conflicting,
                "action": "rename-original",
            }
        )
        found[name] = {"path": name, "status": "invalid", "format": "file"}
    return list(found.values()), issues


def _input_candidate(value: object) -> dict:
    value = object_value(value)
    explicitly_declared = value.get("basis") == "declared" and (
        value.get("doc") or value.get("sources")
    )
    result = {
        "candidateId": identifier(value.get("candidateId")),
        "name": field_text(value.get("name")),
        "basis": "declared" if explicitly_declared else "inferred",
    }
    if value.get("doc"):
        result["doc"] = document_ref(value["doc"], require_digest=False)
    if "sources" in value:
        sources = []
        for entry in list_value(value["sources"]):
            choice = _source_choice({**object_value(entry), "basis": "declared"})
            if entry.get("basis") != "declared":
                choice["basis"] = "inferred"
            sources.append(choice)
        result["sources"] = sources
    if value.get("parentCandidateId") is not None:
        result["parentCandidateId"] = identifier(value["parentCandidateId"])
    if "dependsOn" in value:
        result["dependsOn"] = [
            _dependency_choice(entry) for entry in list_value(value["dependsOn"])
        ]
    return result


def _dependency_choice(value: object) -> dict:
    value = object_value(value)
    key = "candidateId" if value.get("candidateId") is not None else "module"
    return {
        key: identifier(value.get(key)),
        "source": document_ref(value.get("source"), require_digest=False),
    }


def _source_choice(value: object, *, default: str = "confirmed") -> dict:
    value = object_value(value)
    basis = value.get("basis", default)
    if basis not in ("confirmed", "declared"):
        raise FileIssue("invalid_source_basis")
    result = {"doc": document_ref(value.get("doc"), require_digest=False), "basis": basis}
    if "record" in value:
        result["record"] = document_ref(value["record"], require_digest=False)
    if "quote" in value:
        result["quote"] = source_quote(value["quote"])
    return result


def _encode(snapshot: dict) -> tuple[str, str]:
    raw = json_bytes(snapshot)
    if len(raw) > MAX_SNAPSHOT:
        raise FileIssue("preview_too_large", action="select-specific-sources")
    return "preview-" + digest(raw), base64.urlsafe_b64encode(zlib.compress(raw)).decode()


def _decode(root: Path, path: str, request: dict) -> dict:
    try:
        token = request.get("previewToken")
        if not isinstance(token, str) or len(token) > MAX_SNAPSHOT:
            raise ValueError("invalid token")
        decompressor = zlib.decompressobj()
        raw = decompressor.decompress(
            base64.b64decode(token, altchars=b"-_", validate=True), MAX_SNAPSHOT + 1
        )
        if len(raw) > MAX_SNAPSHOT or not decompressor.eof or decompressor.unused_data:
            raise ValueError("invalid preview")
        value = object_value(unique_json(raw))
        if (
            request.get("previewId") != "preview-" + digest(raw)
            or value.get("root") != str(root)
            or value.get("path") != path
        ):
            raise ValueError("preview scope changed")
        return value
    except (ValueError, zlib.error, RecursionError) as exc:
        raise FileIssue("preview_invalid", action="reinspect") from exc


def _document_states(documents: list[dict]) -> dict:
    return {
        doc["path"]: [doc["status"], doc.get("byteSha256"), doc.get("format")] for doc in documents
    }


def _source_version(state: list | None) -> list | None:
    return state[:2] if state is not None else None


def _compare(
    root: Path, path: str, snapshot: dict, *, ignore: set[str] | None = None
) -> tuple[dict | None, bytes | None, list[dict]]:
    raw, value, invalid = _read_manifest(root, path)
    after = digest(raw) if raw is not None else None
    if snapshot["manifestDigest"] != after:
        return value, raw, [{"code": "manifest_changed", "path": path, "action": "reinspect"}]
    if raw is not None and value is None or invalid:
        return value, raw, invalid
    documents, _ = _inventory(
        root,
        path,
        snapshot["candidates"],
        snapshot["supplied"],
        value,
        snapshot.get("registryPath"),
    )
    actual, before = _document_states(documents), snapshot["states"]
    issues = []
    for changed in sorted(actual.keys() | before.keys()):
        if changed not in (ignore or set()) and _source_version(
            actual.get(changed)
        ) != _source_version(before.get(changed)):
            code = (
                "preview_source_added"
                if changed not in before
                else "preview_source_removed"
                if changed not in actual
                else "preview_source_changed"
            )
            issues.append(
                {
                    "code": code,
                    "path": changed,
                    "before": before.get(changed),
                    "after": actual.get(changed),
                    "action": "reinspect",
                }
            )
    return value, raw, issues


def _inspect(root: Path, path: str, request: dict) -> dict:
    scope_changes = []
    requested_analysis = request.get("analysis")
    if requested_analysis is not None and (
        not request.get("previewId") or not request.get("previewToken") or request.get("refresh")
    ):
        raise FileIssue("analysis_preview_required", action="inspect-project")
    if request.get("previewId") or request.get("previewToken"):
        snapshot = _decode(root, path, request)
        value, raw, issues = _compare(root, path, snapshot)
        refresh = request.get("refresh") is True
        if issues and (
            not refresh or any(not issue["code"].startswith("preview_source_") for issue in issues)
        ):
            return response("conflict", issues, manifestPath=path)
        preview_id, token = request["previewId"], request["previewToken"]
        documents, inventory_issues = _inventory(
            root,
            path,
            snapshot["candidates"],
            snapshot["supplied"],
            value,
            snapshot.get("registryPath"),
        )
        if refresh:
            # Preserve the first viewed scope. New documents stay at project level
            # until the user selects their role, and changed originals need review.
            baseline = snapshot.get("originalStates", snapshot["states"])
            current = _document_states(documents)
            for name in sorted(current.keys() | baseline.keys()):
                if _source_version(current.get(name)) == _source_version(baseline.get(name)):
                    continue
                state = (
                    "added"
                    if name not in baseline
                    else "missing"
                    if name not in current or current[name][0] == "missing"
                    else "changed"
                )
                scope_changes.append(
                    {
                        "path": name,
                        "scope": state,
                        "before": baseline.get(name),
                        "after": current.get(name),
                    }
                )
            if snapshot["combined"]:
                candidates = [
                    {
                        **candidate,
                        "sources": [
                            entry
                            for entry in candidate.get("sources", [])
                            if _source_version(current.get(entry["doc"]["path"]))
                            == _source_version(baseline.get(entry["doc"]["path"]))
                        ],
                    }
                    for candidate in snapshot["candidates"]
                ]
                snapshot["candidates"] = candidates
                main = snapshot.get("mainDoc")
                if main and _source_version(current.get(main["path"])) != _source_version(
                    baseline.get(main["path"])
                ):
                    snapshot["mainDoc"] = None
                    for candidate in candidates:
                        candidate.pop("doc", None)
            snapshot.update(states=current, originalStates=baseline, scopeChanges=scope_changes)
            preview_id, token = _encode(snapshot)
            issues = []
    else:
        raw, value, issues = _read_manifest(root, path)
        supplied = [
            document_ref(ref, require_digest=False)
            for ref in list_value(request.get("sources", []))
        ]
        candidates = [
            _input_candidate(candidate)
            for candidate in list_value(request.get("candidates", []), 256)
        ]
        registry_path = None
        if value is None and not candidates and raw is None:
            candidates, registry_path = _candidates_from_registry(root)
        if len({candidate["candidateId"] for candidate in candidates}) != len(candidates):
            raise FileIssue("duplicate_candidate_id")
        documents, inventory_issues = _inventory(
            root, path, candidates, supplied, value, registry_path
        )
        name = root.name or "项目"
        project_id = value["project"]["id"] if value else str(uuid.uuid4())
        discovered = [item for item in documents if item.get("byteSha256")]
        readme = next(
            (
                item
                for item in discovered
                if "/" not in item["path"] and Path(item["path"]).stem.casefold() == "readme"
            ),
            None,
        )
        main_doc = {"path": readme["path"]} if readme else None
        combined = not value and not candidates and raw is None
        if combined:
            fallback = {
                "candidateId": "whole-project",
                "name": name,
                "basis": "inferred",
                "sources": [
                    {"doc": {"path": item["path"]}, "basis": "inferred"} for item in discovered
                ],
            }
            if main_doc:
                fallback["doc"] = main_doc
            candidates = [fallback]
        snapshot = {
            "root": str(root),
            "path": path,
            "name": name,
            "projectId": project_id,
            "manifestDigest": digest(raw) if raw is not None else None,
            "states": _document_states(documents),
            "candidates": candidates,
            "supplied": supplied,
            "mainDoc": main_doc,
            "combined": combined,
            "registryPath": registry_path,
        }
        preview_id, token = _encode(snapshot)
    known = []
    if value:
        known = [
            {**item, "candidateId": item["id"], "basis": "confirmed"}
            for item in _with_summaries(root, value["modules"], documents)
        ]
    candidates = [*known, *snapshot["candidates"]]
    project = {
        **(value["project"] if value else {"name": snapshot["name"]}),
        "basis": "confirmed" if value else "inferred",
    }
    if snapshot.get("mainDoc") and not value:
        project["doc"] = snapshot["mainDoc"]
    analysis_base = {
        "structureId": value["structure"]["id"] if value else None,
        "manifestSha256": snapshot["manifestDigest"],
    }
    verified = None
    working_selection = request.get("selection", {})
    if requested_analysis is not None:
        text_originals = {
            doc["path"] for doc in documents if doc["format"] == "text" and doc.get("byteSha256")
        }

        def analysis_ref(ref: dict) -> dict:
            if ref["path"] not in text_originals:
                raise FileIssue(
                    "analysis_source_requires_text_readback",
                    ref["path"],
                    "choose-verifiable-original",
                )
            return _chosen_ref(root, path, snapshot, ref)

        try:
            verified = verify_analysis(
                root,
                requested_analysis,
                working_selection,
                analysis_base,
                project,
                candidates,
                analysis_ref,
            )
            working_selection = verified["selection"]
        except FileIssue as exc:
            return response(
                "conflict", [exc.issue], manifestPath=path, analysis={"status": "rejected"}
            )
    changes = [{"path": path, "action": "conflict"}] if issues else []
    candidate_map, structure_changes = {}, []
    if not issues:
        try:
            plan = _plan(root, path, snapshot, value, raw, working_selection)
            changes, candidate_map, structure_changes = (
                plan["fileChanges"],
                plan["candidateMap"],
                plan["structureChanges"],
            )
        except FileIssue as exc:
            if verified is not None:
                return response(
                    "conflict", [exc.issue], manifestPath=path, analysis={"status": "rejected"}
                )
            issues.append(exc.issue)
    for doc in documents:
        if "byteSha256" in doc:
            kind = "textSha256" if "textSha256" in doc else "byteSha256"
            doc["reference"] = {"path": doc["path"], kind: doc[kind]}
        if doc["status"] != "readable":
            inventory_issues.append(
                {
                    "code": f"document_{doc['status']}",
                    "path": doc["path"],
                    "action": "review-original",
                }
            )
    scope_changes = snapshot.get("scopeChanges", scope_changes)
    added = [entry["path"] for entry in scope_changes if entry["scope"] == "added"]
    missing = [entry["path"] for entry in scope_changes if entry["scope"] == "missing"]
    possible_moves = []
    if len(added) == len(missing) == 1 and Path(added[0]).suffix == Path(missing[0]).suffix:
        possible_moves = [
            {
                "path": added[0],
                "previousPath": missing[0],
                "kind": "possible-document-move",
                "basis": "inferred",
            }
        ]
    return response(
        "preview",
        [*issues, *inventory_issues],
        previewId=preview_id,
        previewToken=token,
        manifestPath=path,
        structure=value["structure"] if value else None,
        project=project,
        modules=candidates,
        documents=documents,
        analysisBase=analysis_base,
        fileChanges=changes,
        candidateMap=candidate_map,
        structureChanges=structure_changes,
        scopeChanges=scope_changes,
        possibleRelationships=possible_moves,
        defaultSelection="whole-project" if snapshot["combined"] else "declared",
        adapter="kernel-module-registry" if snapshot["registryPath"] else None,
        **({"analysis": verified} if verified is not None else {}),
    )


def _read(root: Path, manifest_path: str, request: dict) -> dict:
    path = relative(request.get("path"))
    locator = field_text(request["locator"], 1000) if request.get("locator") is not None else None
    ref = None
    text_hint = False
    if request.get("previewId") or request.get("previewToken"):
        snapshot = _decode(root, manifest_path, request)
        state = snapshot["states"].get(path)
        if state and state[0] != "invalid":
            ref = {"path": path}
            if state[1]:
                ref["byteSha256"] = state[1]
            text_hint = len(state) > 2 and state[2] == "text"
    else:
        _, value, _ = _read_manifest(root, manifest_path)
        if value:
            refs = [doc for _, _, doc in references(value)]
            if path in aliases(doc["path"] for doc in refs):
                raise FileIssue("path_alias_conflict", path, "rename-original")
            matching = [doc for doc in refs if doc["path"] == path]
            ref = next(
                (doc for doc in matching if doc.get("locator") == locator),
                matching[0] if matching else None,
            )
    if ref is None:
        raise FileIssue("document_not_in_scope", path, "inspect-project")
    doc = detect_document(
        root, {**ref, **({"locator": locator} if locator else {})}, body=True, text_hint=text_hint
    )
    issues = []
    if doc["status"] != "readable":
        issues.append(
            {"code": f"document_{doc['status']}", "path": path, "action": "review-original"}
        )
    if doc.get("issue"):
        issues.append(doc["issue"])
    if doc.get("truncated"):
        issues.append(
            {"code": "inline_preview_limit", "path": path, "action": "open-in-local-reader"}
        )
    status = "missing" if doc["status"] == "missing" else "partial" if issues else "read"
    return response(status, issues, document=doc)


def _source_refs(
    root: Path, path: str, snapshot: dict, choices: object, existing: list[dict]
) -> list[dict]:
    sources = []
    originals = {}
    for entry in list_value(choices):
        if isinstance(entry, dict) and entry.get("basis") == "inferred":
            entry = {**entry, "basis": "confirmed"}
        choice = _source_choice(entry)
        if choice not in existing:
            for kind in ("doc", "record"):
                if kind in choice:
                    choice[kind] = _chosen_ref(root, path, snapshot, choice[kind])
            if "quote" in choice:
                first, last = verify_quote(root, choice["doc"], choice["quote"], originals)
                choice["doc"]["locator"] = (
                    f"第 {first} 行" if first == last else f"第 {first}–{last} 行"
                )
        if choice not in sources:
            sources.append(choice)
    return sources


def _chosen_ref(root: Path, path: str, snapshot: dict, value: object) -> dict:
    selected = document_ref(value, require_digest=False)
    name = selected["path"]
    scope = snapshot["states"].get(name)
    if normalized_name(name) == normalized_name(path) or not scope or scope[0] == "invalid":
        raise FileIssue("document_not_in_scope", name, "reinspect-with-source")
    return pin_document(root, selected)


def _generated_doc(kind: str, item: dict, old_doc: dict | None = None) -> tuple[dict, bytes]:
    name = " ".join(item["name"].splitlines())
    lines = [f"# {name}", "", item.get("description", "职责待确认。"), ""]
    sources = [source["doc"] for source in item.get("sources", [])]
    if old_doc and old_doc not in sources:
        sources.insert(0, old_doc)
    if sources:
        lines += ["## 原材料", ""]
        for source in sources:
            locator = " ".join(source.get("locator", "").split())
            shown_path = source["path"].replace("`", "\\`")
            lines.append(f"- `{shown_path}`" + (f" · {locator}" if locator else ""))
    raw = ("\n".join(lines) + "\n").encode()
    fingerprint = digest(raw)
    stem = digest(item["id"].encode())[:24]
    doc_path = f"docs/xiaobai/{kind}/{stem}-{fingerprint[:20]}.md"
    return {"path": doc_path, "textSha256": fingerprint}, raw


def _object_plan(
    root: Path, path: str, snapshot: dict, entry: dict, old: dict | None, item_id: str, kind: str
) -> tuple[dict, tuple[str, bytes] | None]:
    item = {
        **(old or {}),
        "id": item_id,
        "name": field_text(entry.get("name", (old or {}).get("name"))),
    }
    old_doc = item.get("doc")
    if "sources" in entry:
        item["sources"] = _source_refs(
            root, path, snapshot, entry["sources"], item.get("sources", [])
        )
    if entry.get("doc") is not None:
        item["doc"] = _chosen_ref(root, path, snapshot, entry["doc"])
    if "description" in entry:
        item["description"] = field_text(entry["description"], 32_000)
    generate = "doc" not in item or (
        "description" in entry and (not old or item["description"] != old.get("description"))
    )
    if not generate:
        return item, None
    original = item.get("doc", old_doc)
    if original and all(source["doc"] != original for source in item.get("sources", [])):
        item["sources"] = [*item.get("sources", []), {"doc": original, "basis": "confirmed"}]
    item["doc"], raw = _generated_doc(kind, item)
    return item, (item["doc"]["path"], raw)


def _plan(
    root: Path, path: str, snapshot: dict, value: dict | None, raw: bytes | None, selection: object
) -> dict:
    selection = object_value(selection)
    options = {item["candidateId"]: item for item in snapshot["candidates"]}
    existing = {item["id"]: item for item in value["modules"]} if value else {}
    candidate_rows = (
        list_value(selection["modules"], 256)
        if "modules" in selection
        else ([] if value else list(options.values()))
    )
    project_entry = {"name": snapshot["name"]}
    if value:
        project_entry = {}
    elif snapshot["mainDoc"]:
        project_entry["doc"] = snapshot["mainDoc"]
    project_entry.update(object_value(selection.get("project", {})))
    project, written = _object_plan(
        root,
        path,
        snapshot,
        project_entry,
        value["project"] if value else None,
        snapshot["projectId"],
        "project",
    )
    writes = dict([written]) if written else {}
    mapping = {module_id: module_id for module_id in existing}
    chosen = {}
    project_ns = uuid.uuid5(uuid.NAMESPACE_URL, f"xiaobai-project:{project['id']}")
    used = set()
    for value_row in candidate_rows:
        row = object_value(value_row)
        candidate_id = identifier(row.get("candidateId", row.get("id")))
        fallback = options.get(candidate_id, {})
        old_id = row.get("id", candidate_id if candidate_id in existing else None)
        if old_id is not None and identifier(old_id) not in existing:
            raise FileIssue("unknown_module_id")
        item_id = old_id or fallback.get("proposedId") or str(uuid.uuid5(project_ns, candidate_id))
        if item_id in used or (item_id in existing and old_id is None) or candidate_id in chosen:
            raise FileIssue("duplicate_module_id")
        mapping[candidate_id] = item_id
        used.add(item_id)
        chosen[candidate_id] = {**fallback, **row}
        if fallback.get("basis") == "inferred" and not (
            "modules" in selection and "dependsOn" in row
        ):
            chosen[candidate_id].pop("dependsOn", None)
    modules = dict(existing)
    for candidate_id, row in chosen.items():
        item_id = mapping[candidate_id]
        old = existing.get(item_id)
        item, written = _object_plan(root, path, snapshot, row, old, item_id, "modules")
        if written:
            writes[written[0]] = written[1]
        if "parentCandidateId" in row:
            parent = row["parentCandidateId"]
            if parent is not None and parent not in mapping:
                raise FileIssue("missing_parent_candidate")
            item["parentId"] = mapping[parent] if parent is not None else None
        elif "parentId" in row:
            item["parentId"] = identifier(row["parentId"]) if row["parentId"] is not None else None
        item.setdefault("parentId", None)
        if "dependsOn" in row:
            dependencies = []
            for dependency in list_value(row["dependsOn"]):
                dep = _dependency_choice(dependency)
                target = dep.get("module") or mapping.get(dep.get("candidateId"))
                if not target:
                    raise FileIssue("missing_dependency_candidate")
                dependencies.append(
                    {"module": target, "source": _chosen_ref(root, path, snapshot, dep["source"])}
                )
            item["dependsOn"] = dependencies
        item.setdefault("dependsOn", [])
        if "archived" in row:
            if not isinstance(row["archived"], bool):
                raise FileIssue("invalid_archived_value")
            if row["archived"]:
                item["archived"] = True
            else:
                item.pop("archived", None)
        modules[item_id] = item
    invalid = relation_issues(list(modules.values()))
    if invalid:
        issue = FileIssue(invalid[0]["code"], action="adjust-module-structure")
        issue.issue.update(invalid[0])
        raise issue
    module_list = list(modules.values())
    changed = not value or value["project"] != project or value["modules"] != module_list
    previous, structure_id = None, None
    if value:
        structure_id = value["structure"]["id"]
        if changed:
            old_path = archive_path(path, structure_id)
            previous = {
                "id": structure_id,
                "manifest": {"path": old_path, "byteSha256": digest(raw)},
            }
            writes[old_path] = raw
    if changed:
        structure_id = str(
            uuid.uuid5(project_ns, digest(json_bytes([previous, project, module_list])))
        )
    manifest = (
        {
            "format": FORMAT,
            "structure": {"id": structure_id, "previous": previous},
            "project": project,
            "modules": module_list,
        }
        if changed
        else value
    )
    if changed:
        writes[path] = json_bytes(manifest)
        if len(writes[path]) > MAX_TEXT:
            raise FileIssue("manifest_too_large", path, "select-fewer-sources")
    file_actions = {path: "update" if changed and value else "create" if changed else "reuse"}
    for written_path, written_raw in writes.items():
        if written_path == path:
            continue
        try:
            old_bytes = read_bytes(
                root,
                written_path,
                MAX_HASH,
                internal=written_path.startswith(namespace(path) + "/"),
            )
            file_actions[written_path] = "reuse" if old_bytes == written_raw else "conflict"
        except FileNotFoundError:
            file_actions[written_path] = "create"
    for _, _, ref in references(manifest):
        file_actions.setdefault(ref["path"], "reuse")
    structure_changes = []
    for item_id, item in modules.items():
        old = existing.get(item_id)
        action = (
            "create"
            if not old
            else "archive"
            if item.get("archived") and not old.get("archived")
            else "update"
            if old != item
            else "retain"
        )
        structure_changes.append({"id": item_id, "name": item["name"], "action": action})
    return {
        "fileChanges": [{"path": name, "action": action} for name, action in file_actions.items()],
        "candidateMap": mapping,
        "structureChanges": structure_changes,
        "manifest": manifest,
        "writes": writes,
    }


def _save_receipt(
    root: Path, path: str, journal: dict, status: str, issues: list[dict] | None = None, **extra
) -> dict:
    opened = _open(root, path, journal["structureId"])
    if opened["status"] not in {"opened", "partial"}:
        issues = [
            *(issues or []),
            {"code": "saved_structure_unavailable", "path": path, "action": "provide-history"},
        ]
        status = "partial"
    elif opened.get("manifestSha256") != journal["manifestDigest"]:
        issues = [
            *(issues or []),
            {"code": "saved_structure_changed", "path": path, "action": "reinspect"},
        ]
        status = "partial"
        opened["bindable"] = False
    failures = [
        issue
        for issue in opened["issues"]
        if issue["code"] in {"document_missing", "document_unreadable", "document_changed"}
    ]
    if (failures and status == "saved") or (status == "exported" and (issues or failures)):
        status = "partial"
    opened.update(
        status=status,
        issues=[*(issues or []), *opened["issues"]],
        candidateMap=journal["candidateMap"],
        fileChanges=journal["fileChanges"],
        structureChanges=journal["structureChanges"],
        **extra,
    )
    return opened


def _journal(root: Path, path: str) -> tuple[dict | None, bytes | None]:
    try:
        raw = read_bytes(root, path, MAX_TEXT, internal=True)
    except FileNotFoundError:
        return None, None
    try:
        return object_value(unique_json(raw)), raw
    except ValueError as exc:
        raise FileIssue("operation_journal_invalid", action="inspect-files") from exc


def _pending_outputs(root: Path, saved: dict | None, path: str) -> set[str]:
    if not saved:
        return set()
    outputs = set()
    for name, pin in saved["writeDigests"].items():
        if name == path:
            continue
        try:
            raw = read_bytes(root, name, MAX_HASH, internal=managed_archive(name))
            if digest(raw) == pin:
                outputs.add(name)
        except FileNotFoundError:
            continue
    return outputs


def _portable_sources(
    root: Path, path: str, current: dict | None, manifest: dict, planned: dict
) -> tuple[dict, list[dict]]:
    # Export only material cited by the new or a verified previous structure.
    previous = manifest["structure"]["previous"]
    writes, issues = {}, []
    manifests = [manifest]
    if current and previous:
        entries, history_issues = history(root, current, read_bytes)
        issues.extend(history_issues)
        if current["structure"]["id"] != manifest["structure"]["id"]:
            manifests.append(current)
        manifests.extend(entries.values())
        for entry in [current, *entries.values()]:
            before = entry["structure"]["previous"]
            if before and before["id"] in entries:
                source = before["manifest"]["path"]
                writes[source] = read_bytes(
                    root, source, MAX_TEXT, internal=managed_archive(source, before["id"])
                )
    for version in manifests:
        for _, _, ref in references(version):
            name = ref["path"]
            try:
                remembered = planned.get(name, writes.get(name))
                source = remembered if remembered is not None else read_bytes(root, name, MAX_HASH)
                if "byteSha256" in ref:
                    current_digest = digest(source)
                    expected_digest = ref["byteSha256"]
                else:
                    text = normalized_text(source)
                    current_digest = digest(text.encode()) if text is not None else None
                    expected_digest = ref["textSha256"]
                if current_digest != expected_digest:
                    raise FileIssue("document_changed", name)
                writes[name] = source
            except (FileIssue, OSError):
                issues.append(
                    {
                        "code": "export_source_unavailable",
                        "path": name,
                        "structureId": version["structure"]["id"],
                        "action": "provide-source",
                    }
                )
    return writes, issues


def _save(root: Path, path: str, request: dict) -> dict:
    snapshot = _decode(root, path, request)
    operation = field_text(request.get("operationKey"), 240)
    selection = object_value(request.get("selection", {}))
    export = request.get("exportRoot") is not None
    target = selected_root(request["exportRoot"]) if export else root
    if export and (target.is_relative_to(root) or root.is_relative_to(target)):
        raise FileIssue("export_requires_separate_root", action="select-export-directory")
    request_hash = digest(json_bytes([request["previewId"], selection, export]))
    scope = namespace(path)
    journal_path = f"{scope}/operations/{digest(operation.encode())}.json"
    with project_lock(target, scope):
        previous, prev_bytes = _journal(target, journal_path)
        if previous and previous.get("requestHash") != request_hash:
            raise FileIssue("operation_key_conflict", action="use-new-operation-key")
        if previous:
            existing_result = _open(target, path, previous["structureId"])
            if existing_result.get("manifestSha256") == previous["manifestDigest"]:
                return _save_receipt(
                    target,
                    path,
                    previous,
                    "exported" if export else "saved",
                    previous.get("exportIssues"),
                    exportFiles=previous.get("exportFiles", []),
                )
            if previous.get("state") == "done":
                return _save_receipt(target, path, previous, "partial")
        ignore = _pending_outputs(root, previous, path) if not export else set()
        value, raw, issues = _compare(root, path, snapshot, ignore=ignore)
        if issues:
            return response("conflict", issues, manifestPath=path)
        plan = _plan(root, path, snapshot, value, raw, selection)
        changes = plan["fileChanges"]
        conflicting = [change for change in changes if change["action"] == "conflict"]
        if conflicting:
            return response(
                "conflict",
                [
                    {"code": "write_target_occupied", "path": item["path"], "action": "reinspect"}
                    for item in conflicting
                ],
                manifestPath=path,
                fileChanges=changes,
            )
        manifest = plan["manifest"]
        writes = plan["writes"]
        manifest_bytes = writes.get(path, raw)
        export_issues = []
        if export:
            copies, export_issues = _portable_sources(root, path, value, manifest, writes)
            writes = {**copies, **writes, path: manifest_bytes}
            changes = [
                {
                    **entry,
                    "action": "pending-in-project" if entry["path"] in plan["writes"] else "reuse",
                }
                for entry in changes
            ]
        write_digests = {name: digest(content) for name, content in writes.items()}
        record = {
            "state": "pending",
            "requestHash": request_hash,
            "manifestDigest": digest(manifest_bytes),
            "structureId": manifest["structure"]["id"],
            "candidateMap": plan["candidateMap"],
            "structureChanges": plan["structureChanges"],
            "fileChanges": changes,
            "writeDigests": write_digests,
            "exportFiles": list(writes) if export else [],
            "exportIssues": export_issues,
        }
        if previous and record["writeDigests"] != previous["writeDigests"]:
            raise FileIssue("pending_operation_changed", action="inspect-files")
        if len(json_bytes(record)) > MAX_TEXT:
            raise FileIssue("operation_journal_too_large", action="select-fewer-sources")
        completed = []
        failed_path = path
        try:
            if not previous:
                atomic_write(target, journal_path, json_bytes(record), internal=True)
            for name, content in writes.items():
                if name == path:
                    continue
                failed_path = name
                is_internal = managed_archive(name)
                try:
                    previous_content = read_bytes(target, name, MAX_HASH, internal=is_internal)
                except FileNotFoundError:
                    atomic_write(target, name, content, internal=is_internal)
                else:
                    if previous_content != content:
                        raise FileIssue("write_target_occupied", name, "inspect-files")
                completed.append(name)
            _, _, issues = _compare(
                root, path, snapshot, ignore=set(completed) if not export else None
            )
            if issues:
                return response(
                    "partial" if completed else "conflict",
                    issues,
                    manifestPath=path,
                    completedFiles=completed,
                    fileChanges=changes,
                )
            if path in writes:
                failed_path = path
                expected_digest = snapshot["manifestDigest"] if not export else None
                atomic_write(target, path, writes[path], expected=expected_digest)
                completed.append(path)
            verified = _save_receipt(
                target,
                path,
                record,
                "exported" if export else "saved",
                export_issues,
                completedFiles=completed,
                exportFiles=record["exportFiles"],
            )
            if verified["status"] in {"saved", "exported"}:
                finished = {**record, "state": "done"}
                atomic_write(
                    target,
                    journal_path,
                    json_bytes(finished),
                    expected=digest(prev_bytes or json_bytes(record)),
                    internal=True,
                )
            return verified
        except (FileIssue, OSError) as exc:
            problem = (
                exc.issue
                if isinstance(exc, FileIssue)
                else {
                    "code": "project_write_failed",
                    "path": failed_path,
                    "action": "retry-or-export",
                }
            )
            pending = [file for file in writes if file not in completed]
            return response(
                "partial",
                [problem],
                manifestPath=path,
                completedFiles=completed,
                pendingFiles=pending,
                fileChanges=changes,
            )


def run(operation: str, request: object) -> dict:
    """Operate only inside the caller's explicitly selected project (or export) root."""
    try:
        request = object_value(request)
        root = selected_root(request.get("root"))
        path = relative(request.get("manifestPath", DEFAULT_MANIFEST))
        if operation == "inspect":
            return _inspect(root, path, request)
        if operation == "read":
            return _read(root, path, request)
        if operation == "save":
            return _save(root, path, request)
        if operation == "open":
            return _open(
                root,
                path,
                identifier(request["structureId"]) if request.get("structureId") else None,
            )
        raise FileIssue("unknown_operation")
    except FileIssue as exc:
        status = (
            "partial"
            if exc.issue["code"] in {"file_too_large", "source_changed_during_read"}
            else "conflict"
        )
        return response(status, [exc.issue])
    except (OSError, RuntimeError, KeyError, TypeError, UnicodeError, ValueError):
        return response(
            "partial", [{"code": "project_io_unavailable", "action": "review-project-directory"}]
        )
