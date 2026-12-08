"""Read-only design-asset exposure for the MCP adapter (PK-ASSET-EXP-20261026).

Asset files stay canonical in the workspace; this layer only whitelists
workspace-relative paths, maps ``kernel://assets/...`` URIs and reads bytes.
Every write keeps flowing through the kernel command surface; importing the
core never imports this module and disabling it restores the exact previous
MCP catalog. The manifest tool (``kernel/tools/build_asset_manifest.py``)
imports the whitelist from here so the bridge and the drift checker can never
diverge.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path, PurePosixPath
from urllib.parse import quote, unquote

#: Environment rollback switch: ``PK_ASSET_RESOURCES=0`` disables the whole
#: resources/prompts layer (mirrors ``PK_AGGREGATE_TOOLS`` semantics).
ENV_ASSET_RESOURCES = "PK_ASSET_RESOURCES"
_DISABLED_FLAGS = frozenset({"0", "false", "no", "off"})

#: URI prefix exposed to hosts. One flat namespace; the whitelist decides
#: what is reachable, never the URI shape.
ASSET_URI_PREFIX = "kernel://assets/"

#: Whitelisted workspace-relative directory prefixes (posix, forward
#: slashes). Batches C (architecture/requirements/plans) and D (governance
#: records) plus B (skills) from the MCP migration plan.
WHITELISTED_PREFIXES = (
    "project-package/docs/architecture/",
    "project-package/docs/modules/",
    "project-package/docs/requirements/",
    "project-package/docs/plans/",
    "project-package/skills/",
    "kernel-management/skills/",
    "kernel-management/errors/",
    "kernel-management/knowledge/",
    "kernel-management/rules/",
)

#: Individually whitelisted files (navigation entry points).
WHITELISTED_FILES = (
    "AGENTS.md",
    "kernel-management/project-index/记录导航.md",
)

#: Only text design assets are exposed; binaries stay out of scope.
ALLOWED_SUFFIXES = frozenset({".md", ".json", ".txt"})

#: Safety net for pathological workspaces; the manifest tool is the complete
#: inventory, the resource list is a bounded view of it.
MAX_LIST_FILES = 2000

#: Directories never descended into while collecting assets.
_SKIPPED_DIRS = frozenset(
    {".git", ".venv", "__pycache__", "node_modules", ".workbuddy", ".validation-tmp"}
)

_SKILL_REGISTRY_RELPATH = "kernel-management/skills/project/registry.json"
_SKILL_REGISTRY_RELPATHS = (
    _SKILL_REGISTRY_RELPATH,
    "project-package/skills/registry.json",
)

_MIME_BY_SUFFIX = {
    ".md": "text/markdown",
    ".json": "application/json",
    ".txt": "text/plain",
}

_FRONTMATTER_TITLE = re.compile(r"^title:\s*(.+?)\s*$", re.MULTILINE)
_FRONTMATTER_SUMMARY = re.compile(r"^summary:\s*(.+?)\s*$", re.MULTILINE)


def _flag_off(value: str) -> bool:
    return value.strip().lower() in _DISABLED_FLAGS


def assets_enabled(asset_root, env=None) -> bool:
    """Assets need a configured root and must not be switched off by env."""
    if asset_root is None:
        return False
    environment = os.environ if env is None else env
    value = environment.get(ENV_ASSET_RESOURCES)
    return not (isinstance(value, str) and _flag_off(value))


def normalize_asset_root(value) -> Path:
    """Validate an explicit ``asset_root`` config value into an existing dir.

    Accepts either the JSON-config string or an already-normalized ``Path``:
    ``mcp.create_server`` normalizes once at the config boundary and passes the
    ``Path`` down, so the second call must be idempotent. This idempotence was
    broken until 2026-11-01: a configured ``asset_root`` crashed the MCP server
    before it could expose the flow spec/skills resource index.
    """
    if isinstance(value, Path):
        path = value
    elif isinstance(value, str):
        if not value:
            raise ValueError("asset_root must be a non-empty absolute path string")
        path = Path(value)
    else:
        raise ValueError("asset_root must be a non-empty absolute path string")
    if not path.is_absolute():
        raise ValueError("asset_root must be an absolute path")
    if not path.is_dir():
        raise ValueError("asset_root must be an existing directory")
    return path


def is_whitelisted(rel_posix: str) -> bool:
    """True when a posix relative path is inside the exposure whitelist."""
    if not isinstance(rel_posix, str) or not rel_posix:
        return False
    suffix = PurePosixPath(rel_posix).suffix.lower()
    if suffix not in ALLOWED_SUFFIXES:
        return False
    if rel_posix in WHITELISTED_FILES:
        return True
    return any(rel_posix.startswith(prefix) for prefix in WHITELISTED_PREFIXES)


def list_asset_files(asset_root: Path) -> list[str]:
    """Deterministic posix relpaths of every whitelisted asset file."""
    root = Path(asset_root)
    found: set[str] = set()
    for prefix in WHITELISTED_PREFIXES:
        base = root / Path(*prefix.split("/"))
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if not path.is_file() or path.suffix.lower() not in ALLOWED_SUFFIXES:
                continue
            if _SKIPPED_DIRS.intersection(path.relative_to(root).parts[:-1]):
                continue
            found.add(path.relative_to(root).as_posix())
    for rel in WHITELISTED_FILES:
        path = root / Path(*rel.split("/"))
        if path.is_file() and path.suffix.lower() in ALLOWED_SUFFIXES:
            found.add(rel)
    return sorted(found)[:MAX_LIST_FILES]


def resolve_asset_path(asset_root: Path, uri: str) -> tuple[Path, str]:
    """Map one ``kernel://assets/...`` URI to (path, rel_posix) or raise.

    Defense in depth: percent-decode, reject backslashes, dot segments and
    empty components, require the whitelist, then confirm the normalized
    path still stays inside the asset root.
    """
    if not isinstance(uri, str) or not uri.startswith(ASSET_URI_PREFIX):
        raise ValueError(f"resource URI must start with {ASSET_URI_PREFIX}")
    raw = uri[len(ASSET_URI_PREFIX) :]
    if not raw:
        raise ValueError("resource URI names no asset")
    decoded = unquote(raw)
    if "\\" in decoded or "\x00" in decoded:
        raise ValueError("resource URI contains a rejected character")
    parts = PurePosixPath(decoded).parts
    if not parts or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("resource URI must be a clean relative path")
    rel_posix = "/".join(parts)
    if not is_whitelisted(rel_posix):
        raise ValueError(f"resource is not whitelisted: {rel_posix}")
    root = Path(asset_root)
    path = root / Path(*parts)
    root_resolved = Path(os.path.normpath(str(root)))
    path_resolved = Path(os.path.normpath(str(path)))
    if path_resolved == root_resolved or root_resolved not in path_resolved.parents:
        raise ValueError("resource path escapes the asset root")
    return path_resolved, rel_posix


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _mime_for(rel_posix: str) -> str:
    return _MIME_BY_SUFFIX.get(PurePosixPath(rel_posix).suffix.lower(), "application/octet-stream")


def read_asset(asset_root: Path, rel_posix: str) -> dict:
    """Read one whitelisted asset; returns text plus raw-byte digest facts."""
    root = Path(asset_root)
    path = root / Path(*rel_posix.split("/"))
    data = path.read_bytes()
    return {
        "path": rel_posix,
        "mime": _mime_for(rel_posix),
        "text": data.decode("utf-8"),
        "sha256": sha256_bytes(data),
        "bytes": len(data),
    }


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
        return value[1:-1]
    return value


def _parse_frontmatter(text: str) -> dict:
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end == -1:
        return {}
    block = text[3:end]
    title = _FRONTMATTER_TITLE.search(block)
    summary = _FRONTMATTER_SUMMARY.search(block)
    return {
        "title": _unquote(title.group(1)) if title else None,
        "summary": _unquote(summary.group(1)) if summary else None,
    }


def prompt_catalog(asset_root: Path, *, discovery_names: bool = False) -> list[dict]:
    """Use canonical names for asset indexes and discovery names on MCP."""
    import json

    prompts = []
    prior_names: set[str] = set()
    for relpath in _SKILL_REGISTRY_RELPATHS:
        registry_path = Path(asset_root) / Path(*relpath.split("/"))
        if not registry_path.is_file():
            continue
        try:
            registry = json.loads(registry_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        skills = registry.get("skills") if isinstance(registry, dict) else None
        if not isinstance(skills, list):
            continue
        layer_names: set[str] = set()
        for skill in skills:
            if not isinstance(skill, dict):
                continue
            skill_id = skill.get("skill_id")
            source = skill.get("source")
            version = skill.get("version")
            if not all(isinstance(value, str) and value for value in (skill_id, source, version)):
                continue
            body_path = Path(asset_root) / Path(*source.split("/"))
            if not body_path.is_file():
                continue
            name = skill.get("discovery_name", skill_id) if discovery_names else skill_id
            if not isinstance(name, str) or not name.strip():
                raise ValueError(f"invalid discovery name for {skill_id}")
            keys = {skill_id, name}
            if discovery_names and layer_names.intersection(keys):
                raise ValueError(f"ambiguous skill prompt name for {skill_id}")
            if prior_names.intersection(keys):
                continue
            layer_names.update(keys)
            meta = _parse_frontmatter(body_path.read_text(encoding="utf-8"))
            description = f"{name} v{version}"
            if meta.get("summary"):
                description += f" — {meta['summary']}"
            prompts.append(
                {
                    "skill_id": skill_id,
                    "name": name,
                    "title": meta.get("title") or name,
                    "description": description,
                    "version": version,
                    "source": source,
                }
            )
        prior_names.update(layer_names)
    prompts.sort(key=lambda item: item["name"])
    return prompts


def prompt_body(asset_root: Path, name: str, *, allowed_sources: set[str] | None = None) -> dict:
    """Read the canonical body for an advertised name or its original ID."""
    for prompt in prompt_catalog(asset_root, discovery_names=True):
        if name in (prompt["name"], prompt["skill_id"]):
            if allowed_sources is not None and prompt["source"] not in allowed_sources:
                raise ValueError(f"skill prompt is not in the role manifest: {name}")
            asset = read_asset(asset_root, prompt["source"])
            return {**prompt, "body": asset["text"], "sha256": asset["sha256"]}
    raise ValueError(f"unknown skill prompt: {name}")


class AssetExposure:
    """Async asset operations shared by the MCP handlers; SDK-independent.

    Every method returns plain dicts so the adapter layer stays a thin type
    wrapper and tests run without the ``mcp`` extra installed.

    ``manifest`` is an optional host-produced role/layer manifest (the
    ``role-context-manifest/1`` shape from the execution package tools): when
    present, resources and prompts are filtered to its selected paths, so a
    model never sees the full 168-entry workspace index. The kernel still keeps
    the whitelist as the security boundary; the manifest only narrows it.
    """

    def __init__(self, asset_root: Path, manifest: dict | None = None):
        self.asset_root = Path(asset_root)
        self._allowed_resources: set[str] | None = None
        self._allowed_skill_sources: set[str] | None = None
        if manifest is not None:
            if not isinstance(manifest, dict):
                raise ValueError("asset_manifest must be a JSON object")
            selected = manifest.get("selected")
            if not isinstance(selected, list):
                raise ValueError("asset_manifest.selected must be a list")
            allowed = set()
            for entry in selected:
                if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
                    raise ValueError("asset_manifest selected entries require a path")
                allowed.add(entry["path"])
            self._allowed_resources = allowed
            skills = manifest.get("skills")
            if isinstance(skills, dict) and isinstance(skills.get("index"), list):
                sources = set()
                for entry in skills["index"]:
                    if isinstance(entry, dict) and isinstance(entry.get("path"), str):
                        sources.add(entry["path"])
                self._allowed_skill_sources = sources

    def _resource_allowed(self, rel: str) -> bool:
        if self._allowed_resources is None:
            return True
        return rel in self._allowed_resources

    def _prompt_allowed(self, source: str) -> bool:
        if self._allowed_skill_sources is None:
            return True
        return source in self._allowed_skill_sources

    async def list_resources(self) -> list[dict]:
        items = []
        for rel in list_asset_files(self.asset_root):
            if not self._resource_allowed(rel):
                continue
            path = self.asset_root / Path(*rel.split("/"))
            data = path.read_bytes()
            items.append(
                {
                    "uri": ASSET_URI_PREFIX + quote(rel),
                    "name": rel,
                    "mime": _mime_for(rel),
                    "size": len(data),
                    "sha256": sha256_bytes(data),
                }
            )
        return items

    def resolve_resource(self, uri: str) -> tuple[Path, str]:
        path, rel = resolve_asset_path(self.asset_root, uri)
        if not self._resource_allowed(rel):
            raise ValueError(f"resource is not in the role manifest: {rel}")
        return path, rel

    async def read_resource(self, uri: str) -> dict:
        _path, rel = self.resolve_resource(uri)
        asset = read_asset(self.asset_root, rel)
        return {"uri": uri, **asset}

    async def list_prompts(self) -> list[dict]:
        return [
            prompt for prompt in prompt_catalog(self.asset_root, discovery_names=True)
            if self._prompt_allowed(prompt["source"])
        ]

    async def get_prompt(self, name: str) -> dict:
        if not isinstance(name, str) or not name:
            raise ValueError("prompt name must be a non-empty string")
        return prompt_body(self.asset_root, name, allowed_sources=self._allowed_skill_sources)
