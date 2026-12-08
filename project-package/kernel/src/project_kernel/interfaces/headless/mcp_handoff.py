"""Direct ordinary MCP tools over the existing knowledge query and commands."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from pathlib import Path, PurePosixPath
from typing import Any

from ...contracts.digest import sha256_digest
from .client import HeadlessError

CANONICAL_HANDOFF_ID = "handoff-current"
HANDOFF_ACTIONS = {"knowledge.search", "knowledge.record", "knowledge.revise"}
_BASELINE_CONDITION = "For handoff within this project."
_SCOPE_CONDITION_PREFIX = "__handoff_scope__:"
_MANIFEST_V3_PREFIX = "__handoff_v3__:"
_MANIFEST_V2_PREFIX = "__handoff_v2__:"
_MAX_PROBE_BYTES = 64 * 1024 * 1024
_SCOPE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_LIST_LIMITS = {
    "files": 48,
    "exclusions": 32,
    "open": 24,
}
_DOCS_LIMIT = 32

HANDOFF_INSTRUCTIONS = (
    "Start: handoff_read({}) once; empty=proceed. Re-read only drifted files/docs. "
    "Work natively. End phase with ONE handoff_write(title,claim,files?,exclusions?,open?) "
    "(no extra handoff file); omit ref to update, pass ref for CAS."
)


def normalize_handoff_scope(scope: str | None) -> str | None:
    """Validate and normalize an optional launcher/host handoff scope identifier."""
    if scope is None:
        return None
    if not isinstance(scope, str):
        raise ValueError("handoff_scope must be a string")
    cleaned = scope.strip()
    if not cleaned or not _SCOPE_RE.fullmatch(cleaned):
        raise ValueError("invalid handoff_scope")
    return cleaned


def canonical_handoff_id(handoff_scope: str | None = None) -> str:
    """Return the deterministic knowledge object_id for the active handoff scope."""
    scope = normalize_handoff_scope(handoff_scope)
    if scope is None:
        return CANONICAL_HANDOFF_ID
    digest = sha256_digest({"scope": scope}).split(":")[-1][:16]
    return f"handoff-{digest}"


def handoff_catalog(operations):
    by_action = {item["action"]: item for item in operations.values()}
    tools = {}
    if "knowledge.search" in by_action:
        tools["handoff_read"] = {
            "name": "handoff_read",
            "kind": "query",
            "handoff": True,
            "action": "knowledge.search",
            "description": "Read active handoff with {} (empty=proceed); pass query only for cross-scope lookup.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "query": {"type": "string", "minLength": 1},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                },
            },
        }
    if HANDOFF_ACTIONS <= by_action.keys():
        text = {"type": "string", "minLength": 1, "pattern": r"\S"}
        str_list = {"type": "array", "items": {"type": "string"}}
        fields = {key: {"type": "string", "minLength": 1} for key in ("project_id", "object_id", "revision_id")}
        fields["object_type"] = {"const": "knowledge"}
        tools["handoff_write"] = {
            "name": "handoff_write",
            "kind": "command",
            "handoff": True,
            "action": "knowledge.record",
            "description": (
                "Save concise phase handoff (title, claim, optional files/exclusions/open). "
                "Send all still-open items each time; omitted open or [] clears them. "
                "Omit ref to update active handoff; pass ref for CAS."
            ),
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "claim"],
                "properties": {
                    "title": text,
                    "claim": text,
                    "files": str_list,
                    "exclusions": str_list,
                    "open": str_list,
                    "ref": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": list(fields),
                        "properties": fields,
                    },
                },
            },
        }
    return tools


def handoff_key(arguments):
    return "handoff-" + sha256_digest(arguments).split(":")[-1]


def _normalize_relative_path(raw_path: str) -> str:
    """Validate and normalize a workspace-relative path without escaping root."""
    if not isinstance(raw_path, str) or "\x00" in raw_path:
        raise HeadlessError({"code": "INVALID_INPUT", "message": "files path must be a valid string"})
    norm = raw_path.strip().replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if (
        not norm
        or norm.startswith("/")
        or (len(norm) >= 2 and norm[1] == ":")
        or any(part == ".." for part in norm.split("/"))
    ):
        raise HeadlessError({
            "code": "INVALID_INPUT",
            "message": f"files path must be relative inside workspace: {raw_path}",
        })
    cleaned = PurePosixPath(norm).as_posix()
    if cleaned in {"", "."}:
        raise HeadlessError({
            "code": "INVALID_INPUT",
            "message": f"files path must be relative inside workspace: {raw_path}",
        })
    return cleaned


def _probe_workspace_file(workspace_root: Path | None, raw_path: str) -> dict[str, Any]:
    """Safely inspect file presence and SHA-256 strictly inside workspace_root."""
    norm = _normalize_relative_path(raw_path)
    if workspace_root is None:
        return {"path": norm, "state": "unverified"}
    root_real = workspace_root.resolve()
    target = (root_real / norm).resolve(strict=False)
    if not target.is_relative_to(root_real) or target == root_real:
        raise HeadlessError({
            "code": "INVALID_INPUT",
            "message": f"files path resolves outside workspace: {raw_path}",
        })
    if not target.exists():
        return {"path": norm, "state": "missing"}
    if target.is_dir():
        return {"path": norm, "state": "directory"}
    size = target.stat().st_size
    if size > _MAX_PROBE_BYTES:
        return {"path": norm, "state": "exists_oversized", "bytes": size}
    digest = hashlib.sha256()
    with target.open("rb") as handle:
        while chunk := handle.read(65536):
            digest.update(chunk)
    return {"path": norm, "state": "exists", "sha256": digest.hexdigest(), "bytes": size}


def _dedupe_strings(items: Any, limit: int) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    if not isinstance(items, (list, tuple)):
        return out
    for raw in items:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
        if len(out) >= limit:
            break
    return out


def _parse_manifest(valid_conditions: Any) -> dict[str, Any] | None:
    """Parse v3 or legacy v2 handoff manifest embedded in valid_conditions."""
    if not isinstance(valid_conditions, (list, tuple)):
        return None
    for cond in valid_conditions:
        if not isinstance(cond, str):
            continue
        if cond.startswith(_MANIFEST_V3_PREFIX):
            raw_json = cond[len(_MANIFEST_V3_PREFIX):]
            try:
                parsed = json.loads(raw_json)
            except ValueError:
                return None
            if isinstance(parsed, Mapping) and parsed.get("v") == 3:
                return dict(parsed)
        elif cond.startswith(_MANIFEST_V2_PREFIX):
            raw_json = cond[len(_MANIFEST_V2_PREFIX):]
            try:
                parsed = json.loads(raw_json)
            except ValueError:
                return None
            if isinstance(parsed, Mapping) and parsed.get("v") == 2:
                return {
                    "v": 3,
                    "files": list(parsed.get("evidence_files") or ()),
                    "exclusions": list(parsed.get("exclusions") or ()),
                    "open": list(parsed.get("pending") or ()),
                }
    return None


def _parse_scope_tag(valid_conditions: Any) -> str | None:
    if not isinstance(valid_conditions, (list, tuple)):
        return None
    for cond in valid_conditions:
        if isinstance(cond, str) and cond.startswith(_SCOPE_CONDITION_PREFIX):
            return cond[len(_SCOPE_CONDITION_PREFIX):] or None
    return None


def _build_manifest(
    arguments: Mapping[str, Any],
    prev_manifest: Mapping[str, Any] | None,
    *,
    workspace_root: Path | None,
    read_docs: Mapping[str, str] | None = None,
    module_context: Any = None,
) -> dict[str, Any] | None:
    prev = prev_manifest if isinstance(prev_manifest, Mapping) else {}
    raw_files = arguments.get("files")
    if isinstance(raw_files, (list, tuple)) and len(raw_files) > _LIST_LIMITS["files"]:
        raise HeadlessError({
            "code": "INVALID_INPUT",
            "message": f"files exceeds maximum of {_LIST_LIMITS['files']} entries",
        })

    ordered_files: dict[str, dict[str, Any]] = {}
    for prev_entry in prev.get("files", ()):
        if isinstance(prev_entry, Mapping) and isinstance(prev_entry.get("path"), str):
            ordered_files[prev_entry["path"]] = dict(prev_entry)
    newly_probed: list[dict[str, Any]] = []
    for raw_path in raw_files or ():
        probed = _probe_workspace_file(workspace_root, raw_path)
        ordered_files[probed["path"]] = probed
        newly_probed.append(probed)
    files = list(ordered_files.values())[: _LIST_LIMITS["files"]]

    matched_from_files: dict[str, str] = {}
    matcher = getattr(module_context, "match_workspace_files", None)
    if module_context is not None and callable(matcher) and workspace_root is not None and newly_probed:
        matched_from_files = dict(matcher(workspace_root, newly_probed))

    docs_map: dict[str, str] = {}
    for source_docs in (prev.get("docs"), matched_from_files, read_docs):
        if isinstance(source_docs, Mapping):
            for mod_id, digest in source_docs.items():
                if isinstance(mod_id, str) and mod_id and isinstance(digest, str) and digest:
                    docs_map[mod_id] = digest
    if len(docs_map) > _DOCS_LIMIT:
        kept = list(docs_map)[-_DOCS_LIMIT:]
        docs_map = {k: docs_map[k] for k in kept}

    has_structured = any(key in arguments for key in _LIST_LIMITS) or bool(prev) or bool(docs_map)
    if not has_structured:
        return None

    exclusions = _dedupe_strings(
        [*(prev.get("exclusions") or ()), *(arguments.get("exclusions") or ())],
        _LIST_LIMITS["exclusions"],
    )
    open_items = _dedupe_strings(
        arguments.get("open", ()),
        _LIST_LIMITS["open"],
    )
    manifest: dict[str, Any] = {
        "v": 3,
        "files": files,
        "exclusions": exclusions,
        "open": open_items,
    }
    if docs_map:
        manifest["docs"] = docs_map
    return manifest


def _merge_valid_conditions(
    existing: Any,
    manifest: Mapping[str, Any] | None,
    *,
    handoff_scope: str | None = None,
) -> list[str]:
    conditions: list[str] = [_BASELINE_CONDITION]
    seen = {_BASELINE_CONDITION}
    if isinstance(existing, (list, tuple)):
        for cond in existing:
            if (
                not isinstance(cond, str)
                or not cond
                or cond.startswith((_MANIFEST_V3_PREFIX, _MANIFEST_V2_PREFIX, _SCOPE_CONDITION_PREFIX))
            ):
                continue
            if cond not in seen:
                seen.add(cond)
                conditions.append(cond)
    if handoff_scope is not None:
        conditions.append(_SCOPE_CONDITION_PREFIX + handoff_scope)
    if manifest is not None:
        encoded = _MANIFEST_V3_PREFIX + json.dumps(manifest, ensure_ascii=False, separators=(",", ":"))
        conditions.append(encoded)
    return conditions


def _fetch_record_body(client: Any, ref: dict[str, Any]) -> dict[str, Any] | None:
    data = client.get_record(ref).get("data", {})
    return next(
        (item["body"] for item in data.get("bodies", ()) if item.get("ref") == ref and isinstance(item.get("body"), Mapping)),
        None,
    )


def _classify_live_file(workspace_root: Path | None, prev_entry: Mapping[str, Any]) -> tuple[str, str | None]:
    """Return (normalized_path, drift_label_or_None) without leaking unchanged hashes."""
    path_str = str(prev_entry.get("path", ""))
    prev_state = str(prev_entry.get("state", "unverified"))
    prev_sha = prev_entry.get("sha256")
    try:
        cur = _probe_workspace_file(workspace_root, path_str)
    except HeadlessError:
        return path_str, "invalid"

    norm = cur["path"]
    cur_state = cur["state"]
    cur_sha = cur.get("sha256")
    if workspace_root is None or cur_state == "unverified":
        return norm, None
    if prev_state == "exists" and cur_state == "exists":
        return norm, None if (prev_sha and cur_sha == prev_sha) else "modified"
    if prev_state in {"exists", "exists_oversized"} and cur_state == "missing":
        return norm, "deleted"
    if prev_state == "missing" and cur_state in {"exists", "exists_oversized"}:
        return norm, "created"
    if cur_state == "missing":
        return norm, "missing"
    if prev_state == "exists_oversized" and cur_state == "exists_oversized" and prev_entry.get("bytes") == cur.get("bytes"):
        return norm, None
    return norm, cur_state


def _enrich_hit_from_body(
    hit: dict[str, Any],
    body: Mapping[str, Any] | None,
    *,
    workspace_root: Path | None,
    handoff_scope: str | None = None,
    module_context: Any = None,
) -> dict[str, Any]:
    if not isinstance(body, Mapping):
        return hit
    conds = body.get("valid_conditions", ())
    effective_scope = _parse_scope_tag(conds) or handoff_scope
    if effective_scope is not None:
        hit["scope"] = effective_scope
    manifest = _parse_manifest(conds)
    if manifest is None:
        return hit

    files: list[str] = []
    drifted: list[str] = []
    for entry in manifest.get("files", ()):
        if not isinstance(entry, Mapping):
            continue
        norm, drift = _classify_live_file(workspace_root, entry)
        if norm:
            files.append(norm)
        if drift is not None:
            drifted.append(f"{norm}:{drift}")
    if files:
        hit["files"] = files
    if drifted:
        hit["drifted"] = drifted
    raw_docs = manifest.get("docs")
    if isinstance(raw_docs, Mapping) and raw_docs:
        checker = getattr(module_context, "check_doc_drift", None)
        if module_context is not None and callable(checker):
            docs_list, drifted_docs = checker(raw_docs)
        else:
            docs_list = [k for k in raw_docs if isinstance(k, str) and k]
            drifted_docs = []
        if docs_list:
            hit["docs"] = docs_list
        if drifted_docs:
            hit["drifted_docs"] = drifted_docs
    exclusions = list(manifest.get("exclusions", ()))
    if exclusions:
        hit["exclusions"] = exclusions
    open_items = list(manifest.get("open", ()))
    if open_items:
        hit["open"] = open_items
    return hit


def handoff_request(
    client,
    arguments,
    operations,
    *,
    workspace_root: Path | None = None,
    handoff_scope: str | None = None,
    module_context: Any = None,
    read_docs: Mapping[str, str] | None = None,
):
    """Translate the small surface; the normal dispatcher still owns every write."""
    scope = normalize_handoff_scope(handoff_scope)
    target_id = canonical_handoff_id(scope)
    lookup_head = getattr(client, "current_knowledge_head", None)

    if "title" not in arguments:
        if "query" not in arguments and scope is not None and lookup_head is not None:
            head = lookup_head(target_id)
            if head is None:
                return None, {"data": {"hits": [], "scope": scope, "has_more": False}}
            active_ref = {
                "project_id": client.project_id,
                "object_type": "knowledge",
                "object_id": target_id,
                "revision_id": head["revision_id"],
            }
            body = _fetch_record_body(client, active_ref)
            if not body:
                return None, {"data": {"hits": [], "scope": scope, "has_more": False}}
            hit = {
                "object_ref": active_ref,
                "title": body.get("title", ""),
                "claim": body.get("claim", ""),
            }
            _enrich_hit_from_body(
                hit,
                body,
                workspace_root=workspace_root,
                handoff_scope=scope,
                module_context=module_context,
            )
            return None, {"data": {"hits": [hit], "scope": scope, "has_more": False}}
        return operations["kernel_query_knowledge_search"], {
            "payload": {
                "query": arguments.get("query", "handoff"),
                "allow_shared": False,
                "limit": arguments.get("limit", 10),
            }
        }

    key = handoff_key({"scope": scope, **arguments} if scope is not None else arguments)
    text = {field: arguments[field] for field in ("title", "claim")}
    ref = arguments.get("ref")

    if ref is None:
        receipt = client.receipt(key)
        if receipt and receipt.get("command") in {"knowledge.record", "knowledge.revise"}:
            return None, {"receipt": receipt, "recovered_by": "command.receipt"}
        head = lookup_head(target_id) if lookup_head is not None else None
        if head is None:
            manifest = _build_manifest(
                arguments,
                None,
                workspace_root=workspace_root,
                read_docs=read_docs,
                module_context=module_context,
            )
            valid_conditions = _merge_valid_conditions((), manifest, handoff_scope=scope)
            return operations["kernel_command_knowledge_record"], {
                "idempotency_key": key,
                "payload": {
                    "knowledge_id": target_id,
                    "revision": {**text, "valid_conditions": valid_conditions},
                },
            }
        active_ref = {
            "project_id": client.project_id,
            "object_type": "knowledge",
            "object_id": target_id,
            "revision_id": head["revision_id"],
        }
        body = _fetch_record_body(client, active_ref)
        if not body:
            raise HeadlessError({"code": "REQUIRED_FACT_UNKNOWN", "message": "pinned handoff body unavailable"})
        if body.get("scope") != "project":
            raise HeadlessError({"code": "PERMISSION_DENIED", "message": "only project knowledge is writable here"})
        prev_manifest = _parse_manifest(body.get("valid_conditions", ()))
        manifest = _build_manifest(
            arguments,
            prev_manifest,
            workspace_root=workspace_root,
            read_docs=read_docs,
            module_context=module_context,
        )
        valid_conditions = _merge_valid_conditions(body.get("valid_conditions", ()), manifest, handoff_scope=scope)
        return operations["kernel_command_knowledge_revise"], {
            "idempotency_key": key,
            "payload": {
                "knowledge_ref": active_ref,
                "expected_head_version": str(head["head_version"]),
                "revision": {**body, **text, "valid_conditions": valid_conditions},
            },
        }

    if ref["project_id"] != client.project_id:
        raise HeadlessError({"code": "SCOPE_MISMATCH", "message": "handoff ref belongs to another project"})
    data = None
    if lookup_head is not None:
        head = lookup_head(ref["object_id"])
    else:
        data = client.query_sync({
            "purpose": "revise current project handoff",
            "object_types": ["knowledge"],
            "inline": "mandatory",
            "mandatory_refs": [ref],
            "max_rows": 1000,
        })["data"]
        head = next((item for item in data["index"] if item["object_id"] == ref["object_id"]), None)
    if head is None or head["revision_id"] != ref["revision_id"]:
        receipt = client.receipt(key)
        if receipt and receipt["command"] == "knowledge.revise":
            return None, {"receipt": receipt, "recovered_by": "command.receipt"}
        if head is None and data is not None and data["gaps"]:
            raise HeadlessError({"code": "REQUIRED_FACT_UNKNOWN", "message": "current knowledge head unavailable in bounded index"})
        raise HeadlessError({"code": "STALE_REVISION", "message": "handoff ref is not current; read again"})
    if data is None:
        data = client.get_record(ref)["data"]
    body = next((item["body"] for item in data["bodies"] if item.get("ref") == ref and "body" in item), None)
    if not body:
        raise HeadlessError({"code": "REQUIRED_FACT_UNKNOWN", "message": "pinned handoff body unavailable"})
    if body.get("scope") != "project":
        raise HeadlessError({"code": "PERMISSION_DENIED", "message": "only project knowledge is writable here"})
    prev_manifest = _parse_manifest(body.get("valid_conditions", ()))
    manifest = _build_manifest(
        arguments,
        prev_manifest,
        workspace_root=workspace_root,
        read_docs=read_docs,
        module_context=module_context,
    )
    valid_conditions = _merge_valid_conditions(body.get("valid_conditions", ()), manifest, handoff_scope=scope)
    return operations["kernel_command_knowledge_revise"], {
        "idempotency_key": key,
        "payload": {
            "knowledge_ref": ref,
            "expected_head_version": str(head["head_version"]),
            "revision": {**body, **text, "valid_conditions": valid_conditions},
        },
    }


def enrich_handoff_write(
    result: Any,
    original_args: Mapping[str, Any],
    op_args: Mapping[str, Any],
    *,
    handoff_scope: str | None = None,
) -> Any:
    """Attach compact verification summary only when a structured manifest was written."""
    if not isinstance(result, Mapping) or "receipt" not in result:
        return result
    payload = op_args.get("payload") if isinstance(op_args, Mapping) else None
    revision = payload.get("revision") if isinstance(payload, Mapping) else None
    manifest = _parse_manifest(revision.get("valid_conditions", ())) if isinstance(revision, Mapping) else None
    if manifest is None:
        return result
    files = manifest.get("files", ())
    verified = sum(1 for item in files if item.get("state") in {"exists", "exists_oversized"})
    missing = [item["path"] for item in files if item.get("state") in {"missing", "directory"}]
    check: dict[str, Any] = {"files": verified}
    docs_map = manifest.get("docs")
    if isinstance(docs_map, Mapping) and docs_map:
        check["docs"] = len(docs_map)
    if missing:
        check["missing"] = missing
    if handoff_scope is not None:
        check["scope"] = handoff_scope
    return {**result, "handoff_check": check}


def enrich_handoff_read(
    client: Any,
    result: Any,
    *,
    workspace_root: Path | None = None,
    handoff_scope: str | None = None,
    module_context: Any = None,
) -> Any:
    """Attach concise structured handoff fields and drifted-only file warnings."""
    if not isinstance(result, Mapping) or not isinstance(result.get("data"), Mapping):
        return result
    data = dict(result["data"])
    raw_hits = data.get("hits", ())
    if not isinstance(raw_hits, list) or not raw_hits:
        return result

    preferred_id = canonical_handoff_id(handoff_scope)
    hits = [dict(h) if isinstance(h, Mapping) else h for h in raw_hits]
    hits.sort(
        key=lambda hit: 0 if isinstance(hit, Mapping) and (hit.get("object_ref") or {}).get("object_id") == preferred_id else 1
    )
    for hit in hits:
        if not isinstance(hit, dict):
            continue
        ref = hit.get("object_ref")
        if not isinstance(ref, Mapping):
            continue
        body = _fetch_record_body(client, dict(ref))
        _enrich_hit_from_body(
            hit,
            body,
            workspace_root=workspace_root,
            handoff_scope=handoff_scope,
            module_context=module_context,
        )
    return {**result, "data": {**data, "hits": hits}}
