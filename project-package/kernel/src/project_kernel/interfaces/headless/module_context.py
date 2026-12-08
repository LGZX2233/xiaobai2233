"""Explicit, bounded module-document packets over the existing asset whitelist.

Only a trusted launcher chooses roots, paths, versions and optional module
retention. Model arguments select source ids. Copies are local projections.
"""

from __future__ import annotations

import json
import os
import re
import stat
import tempfile
from collections.abc import Mapping, Sequence
from copy import deepcopy
from pathlib import Path
from typing import Any
from urllib.parse import quote

from .assets import (
    ASSET_URI_PREFIX,
    AssetExposure,
    normalize_asset_root,
    resolve_asset_path,
    sha256_bytes,
)
from .client import HeadlessError

MODULE_CONTEXT_MAX_BYTES = 7168
_MAX_DOCUMENT_BYTES = 1048576
_MODULE_ID = re.compile(r"^[a-z][a-z0-9_-]{0,47}$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")

MODULE_CONTEXT_SCHEMA = {
    "type": "object",
    "properties": {
        "index": {"type": "boolean", "const": True},
        "modules": {"type": "array", "minItems": 1, "maxItems": 16,
                    "uniqueItems": True, "items": {"type": "string", "pattern": _MODULE_ID.pattern}},
        "offset": {"type": "integer", "minimum": 0},
        "text_offset": {"type": "integer", "minimum": 0},
        "expected_sha256": {"type": "string", "pattern": _SHA256.pattern},
    },
    "oneOf": [{"required": ["index"]}, {"required": ["modules"]}],
    "additionalProperties": False,
}


def _error(code, message):
    return HeadlessError({"code": code, "message": message})


def _encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class _ModuleRetention:
    """Module-scoped, exact-byte copies in a trusted host directory."""

    def __init__(self, config, project_scope):
        if not isinstance(config, dict) or set(config) != {"root", "module_id"}:
            raise ValueError("module_context.retention requires root and module_id")
        module_id = config["module_id"]
        if not isinstance(module_id, str) or not _MODULE_ID.fullmatch(module_id):
            raise ValueError("module_context.retention.module_id is invalid")
        if (not isinstance(project_scope, tuple) or len(project_scope) != 2
                or not all(isinstance(value, str) and value for value in project_scope)):
            raise ValueError("module retention requires a trusted project and store scope")
        self.root = normalize_asset_root(config["root"]).resolve()
        self.scope = dict(project_id=project_scope[0], store_id=project_scope[1], module_id=module_id)

    def path_for(self, entry):
        key = [*self.scope.values(), entry["path"], entry["version"], entry["sha256"]]
        return self.root / f"module-context-v1-{sha256_bytes(_encoded(key))}.snapshot"

    def load(self, path, digest):
        try:
            try:
                info = path.lstat()
            except FileNotFoundError:
                return None
            if (not stat.S_ISREG(info.st_mode)
                    or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                raise _error("INVALID_INPUT", "retained module copy is not a regular file")
            with path.open("rb") as stream:
                raw = stream.read(_MAX_DOCUMENT_BYTES + 1)
        except OSError as exc:
            raise _error("TEMPORARY_UNAVAILABLE", "retained module copy unavailable") from exc
        if len(raw) > _MAX_DOCUMENT_BYTES or sha256_bytes(raw) != digest:
            raise _error("STALE_REVISION", "retained module copy does not match its configured source digest")
        return raw

    def save(self, path, raw):
        digest = sha256_bytes(raw)
        temporary = None
        try:
            try:
                with tempfile.NamedTemporaryFile(dir=self.root, prefix=".module-context-", delete=False) as stream:
                    temporary = Path(stream.name)
                    stream.write(raw)
                    stream.flush()
                    os.fsync(stream.fileno())
                if self.load(path, digest) is None:
                    # Concurrent publishers of the same key have the same
                    # verified bytes. Readers only see complete snapshots.
                    try:
                        os.replace(temporary, path)
                    except OSError:
                        if self.load(path, digest) is None:
                            raise
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
        except OSError as exc:
            raise _error("TEMPORARY_UNAVAILABLE", "could not persist module context") from exc


class ModuleContext:
    """Read selected module docs, with complete JSON and explicit continuations."""

    def __init__(self, config, *, project_scope=None):
        if not isinstance(config, dict) or set(config) - {
            "asset_root", "modules", "manifest", "max_bytes", "version", "retention",
        }:
            raise ValueError("module_context requires a trusted configuration object")
        self.root = normalize_asset_root(config.get("asset_root")).resolve()
        self.max_bytes = config.get("max_bytes", MODULE_CONTEXT_MAX_BYTES)
        if type(self.max_bytes) is not int or not 2048 <= self.max_bytes <= MODULE_CONTEXT_MAX_BYTES:
            raise ValueError("module_context.max_bytes must be between 2048 and 7168")
        self.version = config.get("version", "1")
        if not isinstance(self.version, str) or not 1 <= len(self.version) <= 64:
            raise ValueError("module_context.version must be a bounded non-empty string")
        modules = config.get("modules")
        if not isinstance(modules, dict) or not 1 <= len(modules) <= 16:
            raise ValueError("module_context.modules must explicitly map 1 to 16 module ids")
        self.modules = deepcopy(modules)
        for module_id, entry in self.modules.items():
            if not isinstance(module_id, str) or not _MODULE_ID.fullmatch(module_id):
                raise ValueError("module_context module id is invalid")
            if not isinstance(entry, dict) or set(entry) - {"path", "version", "title", "sha256"}:
                raise ValueError("module_context module entries require path and version")
            source, version = entry.get("path"), entry.get("version")
            if (not isinstance(source, str) or not 1 <= len(source) <= 512
                    or any(part in {"", ".", ".."} for part in source.split("/"))
                    or "\\" in source or ":" in source):
                raise ValueError("module_context path must be a clean whitelisted relative path")
            resolve_asset_path(self.root, ASSET_URI_PREFIX + quote(source))
            if not isinstance(version, str) or not 1 <= len(version) <= 64:
                raise ValueError("module_context module version must be a bounded string")
            if "title" in entry and (not isinstance(entry["title"], str) or not 1 <= len(entry["title"]) <= 128):
                raise ValueError("module_context title must be a bounded non-empty string")
            if "sha256" in entry and (not isinstance(entry["sha256"], str) or not _SHA256.fullmatch(entry["sha256"])):
                raise ValueError("module_context sha256 must be a lowercase raw-byte digest")
        manifest = config.get("manifest")
        if isinstance(manifest, str):
            manifest_path = Path(manifest)
            if not manifest_path.is_absolute() or not manifest_path.is_file():
                raise ValueError("module_context.manifest must be an absolute existing JSON file")
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest is not None and not isinstance(manifest, dict):
            raise ValueError("module_context.manifest must be an object or absolute JSON file")
        self.exposure = AssetExposure(self.root, manifest)
        self.read_digests: dict[str, str] = {}
        self.retention = None
        if "retention" in config:
            self.retention = _ModuleRetention(config["retention"], project_scope)
            if any("sha256" not in entry for entry in self.modules.values()):
                raise ValueError("module retention requires a pinned sha256 for every source")

    async def _read_source(self, module_id):
        entry = self.modules[module_id]
        source = entry["path"]
        path, _ = resolve_asset_path(self.root, ASSET_URI_PREFIX + quote(source))
        try:
            resolved = path.resolve(strict=True)
            if self.root not in resolved.parents or not resolved.is_file():
                raise _error("INVALID_INPUT", "module document resolves outside the trusted asset root")
            # Do not follow reparse points even when their current target is in
            # scope: a manifest identifies canonical files, not mutable links.
            current = path
            while current != self.root:
                if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
                    raise _error("INVALID_INPUT", "module document path contains a link or junction")
                current = current.parent
            if resolved.stat().st_size > _MAX_DOCUMENT_BYTES:
                raise _error("RESULT_TOO_LARGE", "module document exceeds the 1 MiB source limit")
            asset = await self.exposure.read_resource(ASSET_URI_PREFIX + quote(source))
        except (OSError, UnicodeError, ValueError) as exc:
            raise _error("TEMPORARY_UNAVAILABLE", f"module document unavailable: {module_id}") from exc
        if entry.get("sha256") is not None and asset["sha256"] != entry["sha256"]:
            raise _error("STALE_REVISION", f"module document digest differs from the trusted manifest: {module_id}")
        if asset["bytes"] > _MAX_DOCUMENT_BYTES:
            raise _error("RESULT_TOO_LARGE", "module document exceeds the 1 MiB source limit")
        return asset

    async def _read(self, module_id, *, index):
        entry = self.modules[module_id]
        metadata = {
            "module": module_id, "title": entry.get("title", module_id),
            "path": entry["path"], "version": entry["version"],
        }
        if self.retention is None:
            asset = await self._read_source(module_id)
            metadata.update(path=asset["path"], sha256=asset["sha256"], bytes=asset["bytes"],
                            integrity={"sha256_verified": True, "pinned": "sha256" in entry})
            return metadata, asset["text"], None

        # Check current role access even for a previously retained copy.
        try:
            self.exposure.resolve_resource(ASSET_URI_PREFIX + quote(entry["path"]))
        except ValueError as exc:
            raise _error("TEMPORARY_UNAVAILABLE", f"module document unavailable: {module_id}") from exc
        path = self.retention.path_for(entry)
        raw = self.retention.load(path, entry["sha256"])
        origin, pending = "module", None
        if raw is None:
            if index:
                origin = "manifest"
            else:
                asset = await self._read_source(module_id)
                raw = asset["text"].encode("utf-8")
                origin, pending = "project", (path, raw)
        metadata.update(sha256=entry["sha256"], bytes=len(raw) if raw is not None else None,
                        integrity={"sha256_verified": raw is not None, "pinned": True},
                        storage={"retained": raw is not None, "read_from": origin})
        try:
            text = raw.decode("utf-8") if raw is not None and not index else ""
        except UnicodeError as exc:
            raise _error("STALE_REVISION", "retained module copy is not UTF-8") from exc
        return metadata, text, pending

    async def read(self, arguments, *, runtime=None, compact=False):
        """Return a UTF-8 result whose exact compact JSON fits ``max_bytes``.

        Complete documents are packed together. A single large document is
        paged on UTF-8 boundaries; its continuation requires the original hash.
        """
        # The MCP adapter validates this too; keeping the public helper strict
        # prevents a direct host caller from bypassing selection constraints.
        from jsonschema import Draft202012Validator

        if not Draft202012Validator(MODULE_CONTEXT_SCHEMA).is_valid(arguments):
            raise _error("INVALID_INPUT", "module context arguments do not match the schema")
        index = arguments.get("index", False)
        selection = list(self.modules) if index else arguments["modules"]
        if any(module_id not in self.modules for module_id in selection):
            raise _error("INVALID_INPUT", "module is not in the trusted module mapping")
        offset, text_offset = arguments.get("offset", 0), arguments.get("text_offset", 0)
        if offset > len(selection) or (offset == len(selection) and text_offset):
            raise _error("INVALID_INPUT", "module offset is outside the selection")
        if index and (text_offset or "expected_sha256" in arguments):
            raise _error("INVALID_INPUT", "index pages do not accept document continuations")
        if text_offset and "expected_sha256" not in arguments:
            raise _error("INVALID_INPUT", "document continuation requires expected_sha256")
        if compact:
            response = {
                "mode": "index" if index else "modules",
                "manifest_version": self.version,
                "modules": [],
                "complete": offset == len(selection),
            }
            if offset > 0:
                response["offset"] = offset
        else:
            response = {
                "schema": "module-context/1", "manifest_version": self.version,
                "mode": "index" if index else "modules", "selection": selection,
                "offset": offset, "modules": [], "complete": offset == len(selection),
                "next_offset": None, "next_text_offset": None,
                "runtime": deepcopy(runtime) if runtime is not None else {"state": "unknown"},
                "authority": "read-only guidance; current deployment and Kernel checks govern execution",
            }
        if self.retention is not None:
            response["module_scope"] = dict(self.retention.scope)
        if len(_encoded(response)) + 1024 > self.max_bytes:
            raise _error("RESULT_TOO_LARGE", "module context metadata exceeds the configured result bound")
        pending_writes = []
        for position in range(offset, len(selection)):
            metadata, text, pending = await self._read(selection[position], index=index)
            start = text_offset if position == offset else 0
            expected = arguments.get("expected_sha256") if position == offset else None
            if expected is not None and expected != metadata["sha256"]:
                raise _error("STALE_REVISION", "module document changed between pages; restart from text_offset 0")
            if index:
                if compact:
                    item = {
                        "module": metadata["module"],
                        "title": metadata["title"],
                        "path": metadata["path"],
                        "version": metadata["version"],
                    }
                    if "storage" in metadata:
                        item["storage"] = metadata["storage"]
                else:
                    item = {**metadata, "complete": True}
            else:
                raw = text.encode("utf-8")
                try:
                    if start > len(raw):
                        raise ValueError("offset past end")
                    remaining = raw[start:].decode("utf-8")
                except (UnicodeError, ValueError) as exc:
                    raise _error("INVALID_INPUT", "text_offset must be a valid UTF-8 boundary within the document") from exc
                if compact:
                    item = {
                        "module": metadata["module"],
                        "path": metadata["path"],
                        "version": metadata["version"],
                        "text": remaining,
                    }
                    if start > 0:
                        item["text_offset"] = start
                    if "storage" in metadata:
                        item["storage"] = metadata["storage"]
                else:
                    item = {**metadata, "text_offset": start, "text": remaining, "complete": True}
            response["modules"].append(item)
            if compact:
                response["complete"] = position + 1 == len(selection)
                if position + 1 < len(selection):
                    response["next_offset"] = position + 1
                else:
                    response.pop("next_offset", None)
                response.pop("next_text_offset", None)
            else:
                response.update(complete=position + 1 == len(selection),
                                next_offset=position + 1 if position + 1 < len(selection) else None,
                                next_text_offset=None)
            if len(_encoded(response)) <= self.max_bytes:
                if not index:
                    self.read_digests[metadata["module"]] = metadata["sha256"]
                if pending is not None:
                    pending_writes.append(pending)
                continue
            response["modules"].pop()
            if compact:
                response["complete"] = False
                response["next_offset"] = position
                response.pop("next_text_offset", None)
            else:
                response.update(complete=False, next_offset=position, next_text_offset=None)
            if response["modules"]:
                break
            if index:
                raise _error("RESULT_TOO_LARGE", "module index entry exceeds the configured result bound")
            if compact:
                item.update(sha256=metadata["sha256"], text_offset=start, text="", complete=False)
            else:
                item.update(text="", complete=False)
            response["modules"].append(item)
            # A character-index search preserves UTF-8 boundaries and includes
            # JSON escaping costs, not merely the unescaped document byte size.
            low, high = 0, len(remaining)
            while low < high:
                middle = (low + high + 1) // 2
                item["text"] = remaining[:middle]
                response["next_text_offset"] = start + len(item["text"].encode("utf-8"))
                if len(_encoded(response)) <= self.max_bytes:
                    low = middle
                else:
                    high = middle - 1
            if low == 0:
                raise _error("RESULT_TOO_LARGE", "module entry metadata leaves no room for document text")
            item["text"] = remaining[:low]
            response["next_text_offset"] = start + len(item["text"].encode("utf-8"))
            if pending is not None:
                pending_writes.append(pending)
            break
        for path, raw in pending_writes:
            self.retention.save(path, raw)
        return response

    def check_doc_drift(self, recorded_docs: Mapping[str, str]) -> tuple[list[str], list[str]]:
        """Verify recorded module document SHA-256 digests against live workspace files."""
        docs: list[str] = []
        drifted: list[str] = []
        for mod_id, prev_sha in recorded_docs.items():
            if not isinstance(mod_id, str) or not mod_id or not isinstance(prev_sha, str) or not prev_sha:
                continue
            docs.append(mod_id)
            entry = self.modules.get(mod_id)
            if entry is None:
                drifted.append(f"{mod_id}:removed")
                continue
            uri = ASSET_URI_PREFIX + quote(entry["path"])
            try:
                self.exposure.resolve_resource(uri)
                path, _ = resolve_asset_path(self.root, uri)
            except ValueError:
                drifted.append(f"{mod_id}:unavailable")
                continue
            try:
                resolved = path.resolve(strict=False)
                if self.root not in resolved.parents:
                    drifted.append(f"{mod_id}:invalid")
                    continue
                current = path
                bad_link = False
                while current != self.root:
                    if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
                        bad_link = True
                        break
                    current = current.parent
                if bad_link:
                    drifted.append(f"{mod_id}:invalid")
                    continue
                is_live_file = resolved.is_file()
            except OSError:
                drifted.append(f"{mod_id}:unavailable")
                continue
            if not is_live_file:
                if self.retention is not None:
                    try:
                        if self.retention.load(self.retention.path_for(entry), prev_sha) is not None:
                            continue
                    except HeadlessError as exc:
                        if exc.error.get("code") == "STALE_REVISION":
                            drifted.append(f"{mod_id}:modified")
                            continue
                drifted.append(f"{mod_id}:missing")
                continue
            try:
                if resolved.stat().st_size > _MAX_DOCUMENT_BYTES:
                    drifted.append(f"{mod_id}:invalid")
                    continue
                cur_sha = sha256_bytes(resolved.read_bytes())
            except OSError:
                drifted.append(f"{mod_id}:unavailable")
                continue
            if cur_sha != prev_sha:
                drifted.append(f"{mod_id}:modified")
        return docs, drifted

    def match_workspace_files(
        self,
        workspace_root: Path,
        file_entries: Sequence[Mapping[str, Any]],
    ) -> dict[str, str]:
        """Match newly probed workspace files against role-visible module docs."""
        ws_root = workspace_root.resolve()
        allowed: dict[str, str] = {}
        for mod_id, entry in self.modules.items():
            uri = ASSET_URI_PREFIX + quote(entry["path"])
            try:
                self.exposure.resolve_resource(uri)
                doc_path, _ = resolve_asset_path(self.root, uri)
                resolved_doc = doc_path.resolve(strict=False)
            except (OSError, ValueError):
                continue
            if self.root not in resolved_doc.parents:
                continue
            current = doc_path
            bad_link = False
            while current != self.root and self.root in current.parents:
                if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
                    bad_link = True
                    break
                current = current.parent
            if bad_link or not resolved_doc.is_file():
                continue
            allowed[os.path.normcase(str(resolved_doc))] = mod_id

        matched: dict[str, str] = {}
        if not allowed:
            return matched
        for item in file_entries:
            if not isinstance(item, Mapping) or item.get("state") != "exists":
                continue
            rel_path = item.get("path")
            sha = item.get("sha256")
            size = item.get("bytes")
            if (
                not isinstance(rel_path, str)
                or not rel_path
                or not isinstance(sha, str)
                or not _SHA256.fullmatch(sha)
                or type(size) is not int
                or not 0 <= size <= _MAX_DOCUMENT_BYTES
            ):
                continue
            cand = ws_root / rel_path
            current = cand
            bad_link = False
            try:
                while current != ws_root and ws_root in current.parents:
                    if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
                        bad_link = True
                        break
                    current = current.parent
                if bad_link:
                    continue
                resolved_cand = cand.resolve(strict=False)
            except OSError:
                continue
            if ws_root not in resolved_cand.parents:
                continue
            mod_id = allowed.get(os.path.normcase(str(resolved_cand)))
            if mod_id is not None:
                matched[mod_id] = sha
        return matched
