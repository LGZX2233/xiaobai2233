"""Direct ordinary MCP tools over the existing knowledge query and commands."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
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
_HUMAN_MIRROR_CONDITION = "source:human_mirror_edit"
_MAX_PROBE_BYTES = 64 * 1024 * 1024
_GIT_PROBE_TIMEOUT_SECONDS = 3.0
_SCOPE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_MIRROR_META_RE = re.compile(
    r"^<!--\s*xiaobai-mirror\s+v1\s+revision=(?P<revision>\S+)\s+scope=(?P<scope>\S+)\s+body_sha256=(?P<sha>[0-9a-f]{64})\s*-->$"
)
_LIST_LIMITS = {
    "files": 48,
    "exclusions": 32,
    "open": 24,
    "constraints": 16,
    "superseded": 16,
}
_DOCS_LIMIT = 32
_GIT_IGNORE_PREFIXES = (".xiaobai/", ".git/", ".validation-tmp/", "__pycache__/")

HANDOFF_INSTRUCTIONS = (
    "Start: handoff_read({}) once; empty=proceed. Honor constraints; skip superseded; never read .xiaobai/ files. "
    "Re-read only drifted files/docs. "
    "End: ONE handoff_write(title,claim,constraints?,superseded?,files?,exclusions?,open?)."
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
            "description": (
                "Read active handoff with {} (empty=proceed); already includes synced .xiaobai/ mirror (do not re-read it). "
                "Pass query only for cross-scope lookup."
            ),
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
                "Save concise phase handoff (title, claim, optional constraints/superseded/files/exclusions/open). "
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
                    "constraints": str_list,
                    "superseded": str_list,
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


def _probe_git_changed_files(workspace_root: Path | None) -> list[str]:
    """Read-only git status probe to capture modified/untracked files without requiring proxy reads."""
    if workspace_root is None:
        return []
    try:
        root_real = workspace_root.resolve()
        if not (root_real / ".git").exists():
            return []
        proc = subprocess.run(
            ["git", "status", "--porcelain=v1", "-uall"],
            cwd=root_real,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=_GIT_PROBE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return []
    if proc.returncode != 0 or not proc.stdout:
        return []
    found: list[str] = []
    seen: set[str] = set()
    for line in proc.stdout.splitlines():
        if len(line) < 4:
            continue
        raw = line[3:].strip()
        if " -> " in raw:
            raw = raw.split(" -> ", 1)[1].strip()
        if raw.startswith('"') and raw.endswith('"') and len(raw) >= 2:
            raw = raw[1:-1]
        norm = raw.replace("\\", "/")
        while norm.startswith("./"):
            norm = norm[2:]
        if not norm or norm.endswith("/"):
            continue
        if norm.startswith(_GIT_IGNORE_PREFIXES) or any(
            part in {".git", "__pycache__", ".validation-tmp", ".xiaobai"}
            for part in norm.split("/")
        ):
            continue
        if norm not in seen:
            seen.add(norm)
            found.append(norm)
            if len(found) >= _LIST_LIMITS["files"]:
                break
    return found


def _build_manifest(
    arguments: Mapping[str, Any],
    prev_manifest: Mapping[str, Any] | None,
    *,
    workspace_root: Path | None,
    read_docs: Mapping[str, str] | None = None,
    module_context: Any = None,
    auto_git_files: bool = True,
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
    explicit_paths: set[str] = set()
    for raw_path in raw_files or ():
        probed = _probe_workspace_file(workspace_root, raw_path)
        ordered_files[probed["path"]] = probed
        newly_probed.append(probed)
        explicit_paths.add(probed["path"])
    if auto_git_files and workspace_root is not None:
        for git_path in _probe_git_changed_files(workspace_root):
            if git_path in explicit_paths:
                continue
            if len(ordered_files) >= _LIST_LIMITS["files"]:
                break
            try:
                probed = _probe_workspace_file(workspace_root, git_path)
            except HeadlessError:
                continue
            if probed["state"] in {"exists", "exists_oversized"}:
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

    has_structured = (
        any(key in arguments for key in _LIST_LIMITS)
        or bool(prev)
        or bool(docs_map)
        or bool(newly_probed)
    )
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
    constraints = _dedupe_strings(
        arguments["constraints"] if "constraints" in arguments else (prev.get("constraints") or ()),
        _LIST_LIMITS["constraints"],
    )
    superseded = _dedupe_strings(
        arguments["superseded"] if "superseded" in arguments else (prev.get("superseded") or ()),
        _LIST_LIMITS["superseded"],
    )
    manifest: dict[str, Any] = {
        "v": 3,
        "files": files,
        "exclusions": exclusions,
        "open": open_items,
    }
    if constraints:
        manifest["constraints"] = constraints
    if superseded:
        manifest["superseded"] = superseded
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

    constraints = list(manifest.get("constraints", ()))
    if constraints:
        hit["constraints"] = constraints
    superseded = list(manifest.get("superseded", ()))
    if superseded:
        hit["superseded"] = superseded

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


def mirror_relative_path(handoff_scope: str | None = None) -> str:
    """Return the deterministic workspace-relative Markdown mirror path for a handoff scope."""
    scope = normalize_handoff_scope(handoff_scope)
    if scope is None:
        return ".xiaobai/HANDOFF.md"
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", scope).strip(".-")[:64] or "scoped"
    digest8 = hashlib.sha256(scope.encode("utf-8")).hexdigest()[:8]
    return f".xiaobai/handoffs/{slug}-{digest8}.md"


def _resolve_mirror_path(workspace_root: Path, handoff_scope: str | None = None) -> tuple[str, Path]:
    rel = mirror_relative_path(handoff_scope)
    root_real = workspace_root.resolve()
    target = (root_real / rel).resolve(strict=False)
    if not target.is_relative_to(root_real) or target == root_real:
        raise HeadlessError({
            "code": "INVALID_INPUT",
            "message": f"handoff mirror path resolves outside workspace: {rel}",
        })
    return rel, target


def _render_handoff_markdown(
    *,
    title: str,
    claim: str,
    scope: str | None,
    revision_id: str,
    manifest: Mapping[str, Any] | None,
) -> str:
    safe_title = " ".join(str(title).splitlines()).strip() or "Handoff"
    safe_claim = str(claim).replace("\r\n", "\n").strip()
    sections: list[str] = [f"# {safe_title}", f"## Summary\n\n{safe_claim}"]
    m = manifest if isinstance(manifest, Mapping) else {}
    for heading, key in (
        ("Constraints", "constraints"),
        ("Superseded (Do Not Reuse)", "superseded"),
        ("Open", "open"),
        ("Exclusions", "exclusions"),
    ):
        items = [str(x).replace("\r", " ").replace("\n", " ").strip() for x in (m.get(key) or ()) if str(x).strip()]
        if items:
            bullets = "\n".join(f"- {item}" for item in items)
            sections.append(f"## {heading}\n\n{bullets}")
    file_entries = [item for item in (m.get("files") or ()) if isinstance(item, Mapping) and item.get("path")]
    if file_entries:
        bullets = "\n".join(
            f"- {item['path']} ({item.get('state', 'unknown')})" for item in file_entries
        )
        sections.append(f"## Files\n\n{bullets}")
    body_text = "\n\n".join(sections) + "\n"
    body_sha = hashlib.sha256(body_text.encode("utf-8")).hexdigest()
    scope_tag = scope if scope is not None else "default"
    meta_line = f"<!-- xiaobai-mirror v1 revision={revision_id} scope={scope_tag} body_sha256={body_sha} -->\n"
    return body_text + "\n" + meta_line


def _parse_handoff_markdown(text: str) -> dict[str, Any] | None:
    normalized = text.replace("\r\n", "\n")
    lines = normalized.splitlines()
    meta_idx = None
    meta_match = None
    for idx in range(len(lines) - 1, -1, -1):
        stripped = lines[idx].strip()
        if not stripped:
            continue
        match = _MIRROR_META_RE.fullmatch(stripped)
        if match is not None:
            meta_idx = idx
            meta_match = match
        break
    if meta_idx is None or meta_match is None:
        return None
    body_text = "\n".join(lines[:meta_idx]).rstrip("\n") + "\n"
    actual_sha = hashlib.sha256(body_text.encode("utf-8")).hexdigest()

    title = ""
    current_section: str | None = None
    summary_lines: list[str] = []
    buckets: dict[str, list[str]] = {
        "constraints": [],
        "superseded": [],
        "open": [],
        "exclusions": [],
    }
    section_aliases = {
        "summary": "summary",
        "constraints": "constraints",
        "superseded": "superseded",
        "superseded (do not reuse)": "superseded",
        "open": "open",
        "exclusions": "exclusions",
        "files": "files",
    }
    for line in body_text.splitlines():
        if line.startswith("# ") and not title:
            title = line[2:].strip()
            continue
        if line.startswith("## "):
            heading = line[3:].strip().lower()
            current_section = section_aliases.get(heading)
            continue
        if current_section == "summary":
            summary_lines.append(line)
        elif current_section in buckets:
            stripped = line.strip()
            if stripped.startswith(("- ", "* ")):
                item = stripped[2:].strip()
                if item:
                    buckets[current_section].append(item)
    claim = "\n".join(summary_lines).strip()
    return {
        "revision": meta_match.group("revision"),
        "scope": meta_match.group("scope"),
        "recorded_sha256": meta_match.group("sha"),
        "actual_sha256": actual_sha,
        "title": title,
        "claim": claim,
        "constraints": buckets["constraints"],
        "superseded": buckets["superseded"],
        "open": buckets["open"],
        "exclusions": buckets["exclusions"],
    }


def write_handoff_mirror(
    *,
    workspace_root: Path | None,
    handoff_scope: str | None,
    title: str,
    claim: str,
    revision_id: str,
    manifest: Mapping[str, Any] | None,
) -> dict[str, Any] | None:
    """Atomically project the active handoff into a readable workspace Markdown file."""
    if workspace_root is None:
        return None
    rel, target = _resolve_mirror_path(workspace_root, handoff_scope)
    target.parent.mkdir(parents=True, exist_ok=True)
    rendered = _render_handoff_markdown(
        title=title,
        claim=claim,
        scope=handoff_scope,
        revision_id=revision_id,
        manifest=manifest,
    )
    tmp_path = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    try:
        tmp_path.write_text(rendered, encoding="utf-8", newline="\n")
        os.replace(tmp_path, target)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
    m = manifest if isinstance(manifest, Mapping) else {}
    files = m.get("files", ())
    verified = sum(1 for item in files if isinstance(item, Mapping) and item.get("state") in {"exists", "exists_oversized"})
    open_count = len(m.get("open", ()))
    safe_title = " ".join(str(title).splitlines()).strip() or "Handoff"
    return {
        "path": rel,
        "summary": f"{safe_title} | files:{verified} | open:{open_count} | mirror:{rel}",
    }


def sync_handoff_mirror_on_read(
    client: Any,
    operations: Mapping[str, Any] | None,
    *,
    workspace_root: Path | None,
    handoff_scope: str | None,
    head: Mapping[str, Any] | None,
    body: Mapping[str, Any] | None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Ingest a clean human edit from the Markdown mirror, or report a conflict safely."""
    if workspace_root is None or head is None or body is None:
        return None, None, None
    rel, target = _resolve_mirror_path(workspace_root, handoff_scope)
    if not target.is_file():
        return None, None, None
    raw_text = target.read_text(encoding="utf-8", errors="replace")
    if not raw_text.strip():
        return None, None, None
    parsed = _parse_handoff_markdown(raw_text)
    if parsed is None:
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "missing_mirror_metadata",
            "ledger_revision": head.get("revision_id"),
        }
    if parsed["actual_sha256"] == parsed["recorded_sha256"]:
        return None, None, None
    if parsed["revision"] != head.get("revision_id"):
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "concurrent_ledger_update",
            "mirror_revision": parsed["revision"],
            "ledger_revision": head.get("revision_id"),
            "mirror_title": parsed["title"],
            "mirror_claim": parsed["claim"],
        }
    if not operations or "kernel_command_knowledge_revise" not in operations:
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "read_only_session",
            "ledger_revision": head.get("revision_id"),
        }
    if body.get("scope") != "project":
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "non_project_scope",
        }
    new_title = parsed["title"] or str(body.get("title", "")).strip()
    new_claim = parsed["claim"] or str(body.get("claim", "")).strip()
    if not new_title or not new_claim:
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "empty_title_or_claim",
            "ledger_revision": head.get("revision_id"),
        }
    prev_manifest = _parse_manifest(body.get("valid_conditions", ())) or {}
    manifest: dict[str, Any] = {
        "v": 3,
        "files": list(prev_manifest.get("files") or ()),
        "exclusions": _dedupe_strings(parsed["exclusions"], _LIST_LIMITS["exclusions"]),
        "open": _dedupe_strings(parsed["open"], _LIST_LIMITS["open"]),
    }
    constraints = _dedupe_strings(parsed["constraints"], _LIST_LIMITS["constraints"])
    superseded = _dedupe_strings(parsed["superseded"], _LIST_LIMITS["superseded"])
    if constraints:
        manifest["constraints"] = constraints
    if superseded:
        manifest["superseded"] = superseded
    if isinstance(prev_manifest.get("docs"), Mapping) and prev_manifest["docs"]:
        manifest["docs"] = dict(prev_manifest["docs"])

    scope = normalize_handoff_scope(handoff_scope)
    target_id = canonical_handoff_id(scope)
    active_ref = {
        "project_id": client.project_id,
        "object_type": "knowledge",
        "object_id": target_id,
        "revision_id": head["revision_id"],
    }
    valid_conditions = _merge_valid_conditions(body.get("valid_conditions", ()), manifest, handoff_scope=scope)
    if _HUMAN_MIRROR_CONDITION not in valid_conditions:
        valid_conditions.append(_HUMAN_MIRROR_CONDITION)
    rev_desc = operations["kernel_command_knowledge_revise"]
    idem_key = handoff_key({
        "mirror_ingest": target_id,
        "rev": head["revision_id"],
        "sha": parsed["actual_sha256"],
    })
    rev_payload = {
        "knowledge_ref": active_ref,
        "expected_head_version": str(head["head_version"]),
        "revision": {
            **body,
            "title": new_title,
            "claim": new_claim,
            "valid_conditions": valid_conditions,
        },
    }
    res = client.command(
        rev_desc["skill"],
        rev_desc["action"],
        rev_payload,
        idempotency_key=idem_key,
        expected_heads=(),
        protocol=rev_desc.get("protocol", "1.0.0"),
    )
    receipt = res.get("receipt") if isinstance(res, Mapping) else None
    if not isinstance(receipt, Mapping) or receipt.get("status") != "committed" or not receipt.get("object_refs"):
        return None, None, {
            "conflict": True,
            "path": rel,
            "reason": "mirror_ingest_rejected",
            "ledger_revision": head.get("revision_id"),
        }
    new_ref = dict(receipt["object_refs"][0])
    new_body = _fetch_record_body(client, new_ref)
    write_handoff_mirror(
        workspace_root=workspace_root,
        handoff_scope=scope,
        title=new_title,
        claim=new_claim,
        revision_id=new_ref["revision_id"],
        manifest=manifest,
    )
    return new_ref, new_body, {"ingested": True, "path": rel}


def _attach_skip_mirror_hint(
    hit: dict[str, Any],
    *,
    workspace_root: Path | None,
    handoff_scope: str | None,
    mirror_status: Mapping[str, Any] | None,
) -> None:
    """Tell callers the exact workspace mirror path already included in handoff_read."""
    if workspace_root is None:
        return
    if isinstance(mirror_status, Mapping) and mirror_status.get("conflict"):
        return
    if isinstance(mirror_status, Mapping) and mirror_status.get("ingested") and mirror_status.get("path"):
        hit["skip_mirror_read"] = str(mirror_status["path"])
        return
    rel, target = _resolve_mirror_path(workspace_root, handoff_scope)
    if target.is_file():
        hit["skip_mirror_read"] = rel


def handoff_request(
    client,
    arguments,
    operations,
    *,
    workspace_root: Path | None = None,
    handoff_scope: str | None = None,
    module_context: Any = None,
    read_docs: Mapping[str, str] | None = None,
    handoff_mirror: bool = False,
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
            mirror_status = None
            if handoff_mirror and workspace_root is not None:
                new_ref, new_body, mirror_status = sync_handoff_mirror_on_read(
                    client,
                    operations,
                    workspace_root=workspace_root,
                    handoff_scope=scope,
                    head=head,
                    body=body,
                )
                if new_ref is not None and new_body is not None:
                    active_ref = new_ref
                    body = new_body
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
            if mirror_status is not None:
                if mirror_status.get("ingested"):
                    hit["mirror_ingested"] = True
                    hit["mirror_path"] = mirror_status["path"]
                elif mirror_status.get("conflict"):
                    hit["mirror_conflict"] = mirror_status
            if handoff_mirror and workspace_root is not None:
                _attach_skip_mirror_hint(
                    hit,
                    workspace_root=workspace_root,
                    handoff_scope=scope,
                    mirror_status=mirror_status,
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
    workspace_root: Path | None = None,
    handoff_scope: str | None = None,
    handoff_mirror: bool = False,
) -> Any:
    """Attach compact verification summary and optional Markdown mirror info."""
    if not isinstance(result, Mapping) or "receipt" not in result:
        return result
    payload = op_args.get("payload") if isinstance(op_args, Mapping) else None
    revision = payload.get("revision") if isinstance(payload, Mapping) else None
    manifest = _parse_manifest(revision.get("valid_conditions", ())) if isinstance(revision, Mapping) else None
    enriched = dict(result)
    if manifest is not None:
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
        enriched["handoff_check"] = check
    receipt = result.get("receipt")
    if (
        handoff_mirror
        and workspace_root is not None
        and isinstance(receipt, Mapping)
        and receipt.get("status") == "committed"
        and isinstance(revision, Mapping)
    ):
        object_refs = receipt.get("object_refs") or ()
        revision_id = ""
        if object_refs and isinstance(object_refs[0], Mapping):
            revision_id = str(object_refs[0].get("revision_id", ""))
        mirror_info = write_handoff_mirror(
            workspace_root=workspace_root,
            handoff_scope=handoff_scope,
            title=str(revision.get("title", "")),
            claim=str(revision.get("claim", "")),
            revision_id=revision_id,
            manifest=manifest,
        )
        if mirror_info is not None:
            enriched["mirror"] = mirror_info
    return enriched


def enrich_handoff_read(
    client: Any,
    result: Any,
    *,
    workspace_root: Path | None = None,
    handoff_scope: str | None = None,
    module_context: Any = None,
    operations: Mapping[str, Any] | None = None,
    handoff_mirror: bool = False,
    allow_mirror_sync: bool = True,
) -> Any:
    """Attach concise structured handoff fields and drifted-only file warnings."""
    if not isinstance(result, Mapping) or not isinstance(result.get("data"), Mapping):
        return result
    data = dict(result["data"])
    raw_hits = data.get("hits", ())
    if not isinstance(raw_hits, list) or not raw_hits:
        return result

    preferred_id = canonical_handoff_id(handoff_scope)
    lookup_head = getattr(client, "current_knowledge_head", None)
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
        ref_dict = dict(ref)
        body = _fetch_record_body(client, ref_dict)
        mirror_status = None
        if (
            allow_mirror_sync
            and handoff_mirror
            and workspace_root is not None
            and ref_dict.get("object_id") == preferred_id
            and lookup_head is not None
            and body is not None
        ):
            head = lookup_head(preferred_id)
            if head is not None and head.get("revision_id") == ref_dict.get("revision_id"):
                new_ref, new_body, mirror_status = sync_handoff_mirror_on_read(
                    client,
                    operations,
                    workspace_root=workspace_root,
                    handoff_scope=handoff_scope,
                    head=head,
                    body=body,
                )
                if new_ref is not None and new_body is not None:
                    hit["object_ref"] = new_ref
                    hit["title"] = new_body.get("title", hit.get("title", ""))
                    hit["claim"] = new_body.get("claim", hit.get("claim", ""))
                    body = new_body
        _enrich_hit_from_body(
            hit,
            body,
            workspace_root=workspace_root,
            handoff_scope=handoff_scope,
            module_context=module_context,
        )
        if mirror_status is not None:
            if mirror_status.get("ingested"):
                hit["mirror_ingested"] = True
                hit["mirror_path"] = mirror_status["path"]
            elif mirror_status.get("conflict"):
                hit["mirror_conflict"] = mirror_status
        if handoff_mirror and workspace_root is not None and ref_dict.get("object_id") == preferred_id:
            _attach_skip_mirror_hint(
                hit,
                workspace_root=workspace_root,
                handoff_scope=handoff_scope,
                mirror_status=mirror_status,
            )
    return {**result, "data": {**data, "hits": hits}}
